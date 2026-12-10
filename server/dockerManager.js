import Docker from "dockerode";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createDockerClient({ dockerHost, socketPath }) {
  if (dockerHost) {
    const normalized = dockerHost.replace(/^tcp:\/\//i, "http://");
    const parsed = new URL(normalized);
    return new Docker({
      protocol: parsed.protocol.replace(/:$/, ""),
      host: parsed.hostname,
      port: Number(parsed.port) || 2375,
    });
  }
  return new Docker({ socketPath: socketPath.replace(/^unix:\/\//, "") });
}

export class DockerManager {
  constructor({
    dockerHost = process.env.DOCKER_HOST || "",
    socketPath = process.env.DOCKER_SOCKET_PATH || "/var/run/docker.sock",
    image = process.env.CHROMIUM_IMAGE || "lscr.io/linuxserver/chromium:latest",
    volumesDir = process.env.VOLUMES_DIR ||
      (process.env.DOCKER_CONTAINER ? "/app/volumes" : path.resolve(process.cwd(), "volumes")),
    hostVolumesDir = process.env.HOST_VOLUMES_DIR ||
      process.env.VOLUMES_DIR ||
      path.resolve(process.cwd(), "volumes"),
    hostChromiumPolicyPath = process.env.HOST_CHROMIUM_POLICY_PATH ||
      path.resolve(process.cwd(), "security/chromium/carbon-policy.json"),
    proxyHost = process.env.DOCKER_PROXY_HOST || "127.0.0.1",
    isDockerMode = Boolean(process.env.DOCKER_CONTAINER),
    edgeNetwork = process.env.EDGE_NETWORK || "carbon-edge",
    egressProxyContainer = process.env.EGRESS_PROXY_CONTAINER || "carbon-egress-proxy",
    egressProxyPort = Number(process.env.EGRESS_PROXY_PORT || 3128),
    memoryMb = Number(process.env.CONTAINER_MEMORY_MB || 2048),
    cpus = Number(process.env.CONTAINER_CPUS || 2),
    pidsLimit = Number(process.env.CONTAINER_PIDS_LIMIT || 512),
    maxActiveContainers = Number(process.env.MAX_ACTIVE_CONTAINERS || 15),
    idleTimeoutMinutes = Number(process.env.CONTAINER_IDLE_TIMEOUT_MINUTES ?? 30),
    dnsServers = process.env.CONTAINER_DNS
      ? process.env.CONTAINER_DNS.split(",").map((s) => s.trim())
      : ["1.1.1.3", "1.0.0.3"],
  } = {}) {
    this.docker = createDockerClient({ dockerHost, socketPath });
    this.image = image;
    this.volumesDir = path.resolve(volumesDir);
    this.hostVolumesDir = hostVolumesDir;
    this.hostChromiumPolicyPath = hostChromiumPolicyPath;
    this.proxyHost = proxyHost;
    this.isDockerMode = isDockerMode;
    this.edgeNetwork = edgeNetwork;
    this.egressProxyContainer = egressProxyContainer;
    this.egressProxyPort = egressProxyPort;
    this.memoryBytes = Math.max(512, memoryMb) * 1024 * 1024;
    this.nanoCpus = Math.round(Math.max(0.5, cpus) * 1e9);
    this.pidsLimit = Math.max(64, pidsLimit);
    this.maxActiveContainers = Math.max(1, maxActiveContainers);
    this.idleTimeoutMs = Math.max(0, idleTimeoutMinutes) * 60 * 1000;
    this.dnsServers = dnsServers;

    this.operations = new Map();
    this.sessionCredentials = new Map();
    this.lastActivity = new Map();
    this.imagePulled = false;
    this.imageUpdateAvailable = false;
    this.lastImageCheck = 0;
    this.isPullingImage = false;
    this.selfContainerId = null;
    this.idleReaperTimer = null;
  }

  assertValidUuid(userUuid) {
    if (typeof userUuid !== "string" || !UUID_REGEX.test(userUuid)) {
      const err = new Error("Invalid user UUID.");
      err.statusCode = 400;
      throw err;
    }
    return userUuid.toLowerCase();
  }

  getUserVolumeDir(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);
    const resolved = path.resolve(this.volumesDir, validUuid);
    if (!resolved.startsWith(`${this.volumesDir}${path.sep}`)) {
      throw new Error("Volume path escapes base directory.");
    }
    return resolved;
  }

  getUserHostVolumeDir(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);
    return path.join(this.hostVolumesDir, validUuid);
  }

  getContainerName(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);
    return `chromium-${validUuid}`;
  }

  getUserNetworkName(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);
    return `carbon-user-${validUuid}`;
  }

  touchActivity(userUuid) {
    try {
      const validUuid = this.assertValidUuid(userUuid);
      this.lastActivity.set(validUuid, Date.now());
    } catch {
      // ignore invalid uuid
    }
  }

  async getSelfContainerId() {
    if (this.selfContainerId) return this.selfContainerId;
    const candidates = [os.hostname(), "carbon-backend"];
    for (const candidate of candidates) {
      try {
        const info = await this.docker.getContainer(candidate).inspect();
        if (info?.Id) {
          this.selfContainerId = info.Id;
          return this.selfContainerId;
        }
      } catch {
        // try next candidate
      }
    }
    return null;
  }

  async getSelfEdgeIp() {
    if (!this.isDockerMode) return null;
    try {
      const selfId = await this.getSelfContainerId();
      if (!selfId) return null;
      const info = await this.docker.getContainer(selfId).inspect();
      return info.NetworkSettings?.Networks?.[this.edgeNetwork]?.IPAddress || null;
    } catch (err) {
      console.warn(`[DockerManager] Could not resolve ${this.edgeNetwork} IP:`, err.message);
      return null;
    }
  }

  async withLock(userUuid, fn) {
    const validUuid = this.assertValidUuid(userUuid);
    const previous = this.operations.get(validUuid) ?? Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    this.operations.set(validUuid, current);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.operations.get(validUuid) === current) {
        this.operations.delete(validUuid);
      }
    }
  }

  async ensureUserNetwork(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);
    const netName = this.getUserNetworkName(validUuid);
    let network;

    try {
      network = this.docker.getNetwork(netName);
      await network.inspect();
    } catch (err) {
      if (err?.statusCode !== 404) throw err;
      network = await this.docker.createNetwork({
        Name: netName,
        Driver: "bridge",
        Internal: true,
        CheckDuplicate: true,
        Labels: {
          "carbon.project": "carbon-labs",
          "carbon.user-uuid": validUuid,
        },
      });
    }

    // Connect hardened Squid egress proxy onto the user's isolated internal network
    try {
      await network.connect({
        Container: this.egressProxyContainer,
        EndpointConfig: {
          Aliases: ["egress-proxy"],
        },
      });
    } catch (err) {
      const msg = String(err?.message || "");
      if (err?.statusCode !== 403 && !msg.includes("already exists")) {
        throw err;
      }
    }

    // Connect backend onto the user's isolated network (backend binds ONLY on carbon-edge, so zero ports are exposed here)
    const selfId = await this.getSelfContainerId();
    if (selfId) {
      try {
        await network.connect({ Container: selfId });
      } catch (err) {
        const msg = String(err?.message || "");
        if (err?.statusCode !== 403 && !msg.includes("already exists")) {
          throw err;
        }
      }
    }

    return netName;
  }

  async cleanupUserNetwork(userUuid) {
    if (!this.isDockerMode) return;
    const validUuid = this.assertValidUuid(userUuid);
    const netName = this.getUserNetworkName(validUuid);
    const network = this.docker.getNetwork(netName);

    try {
      const info = await network.inspect();
      const attachedIds = Object.keys(info.Containers || {});
      const selfId = await this.getSelfContainerId();

      const targetsToDisconnect = new Set([
        ...attachedIds,
        this.egressProxyContainer,
        ...(selfId ? [selfId] : []),
      ]);

      for (const containerRef of targetsToDisconnect) {
        try {
          await network.disconnect({ Container: containerRef, Force: true });
        } catch {
          // ignore already disconnected
        }
      }

      await network.remove();
    } catch (err) {
      if (err?.statusCode !== 404) {
        console.warn(`[DockerManager] Could not remove user network ${netName}:`, err.message);
      }
    }
  }

  async cleanupLegacyContainers() {
    try {
      const rawContainers = await this.docker.listContainers({ all: true });
      const legacyChromium = rawContainers.filter((c) => {
        const rawName = (c.Names?.[0] || "").replace(/^\//, "");
        return rawName.startsWith("chromium-") || Boolean(c.Labels?.["carbon.user-uuid"]);
      });

      if (legacyChromium.length > 0) {
        console.log(
          `[DockerManager] Recycling ${legacyChromium.length} pre-existing browser container(s) into hardened isolation (user volumes preserved)...`,
        );
        await Promise.allSettled(
          legacyChromium.map(async (c) => {
            const container = this.docker.getContainer(c.Id);
            const name = (c.Names?.[0] || "").replace(/^\//, "");
            try {
              if (c.State === "running") {
                await container.stop({ t: 10 });
              }
              await container.remove({ force: true });
              console.log(`[DockerManager] Recycled legacy container: ${name}`);
            } catch (err) {
              if (err?.statusCode !== 304 && err?.statusCode !== 404) {
                console.warn(`[DockerManager] Could not recycle ${name}:`, err.message);
              }
            }
          }),
        );
      }

      await this.cleanupOrphanedUserNetworks();
    } catch (err) {
      console.warn("[DockerManager] Legacy container sweep warning:", err.message);
    }
  }

  async cleanupOrphanedUserNetworks() {
    if (!this.isDockerMode) return;
    try {
      const [networks, containers] = await Promise.all([
        this.docker.listNetworks(),
        this.docker.listContainers({ all: false }),
      ]);

      const activeUuids = new Set();
      for (const c of containers) {
        const labelUuid = c.Labels?.["carbon.user-uuid"];
        if (labelUuid) activeUuids.add(labelUuid.toLowerCase());
      }

      for (const n of networks) {
        if (!n.Name?.startsWith("carbon-user-")) continue;
        const uuid = n.Labels?.["carbon.user-uuid"] || n.Name.slice("carbon-user-".length);
        if (!UUID_REGEX.test(uuid) || activeUuids.has(uuid.toLowerCase())) continue;
        await this.cleanupUserNetwork(uuid);
      }
    } catch (err) {
      console.warn("[DockerManager] Orphaned network sweep warning:", err.message);
    }
  }

  startIdleReaper() {
    if (this.idleTimeoutMs <= 0 || this.idleReaperTimer) return;
    this.idleReaperTimer = setInterval(() => {
      this.reapIdleContainers().catch((err) => {
        console.error("[DockerManager] Idle reaper error:", err.message);
      });
    }, 2 * 60 * 1000);
    this.idleReaperTimer.unref();
  }

  async reapIdleContainers() {
    if (this.idleTimeoutMs <= 0) return;
    const rawContainers = await this.docker.listContainers({ all: false });
    const now = Date.now();

    for (const c of rawContainers) {
      const rawName = (c.Names?.[0] || "").replace(/^\//, "");
      const userUuid = c.Labels?.["carbon.user-uuid"] || (rawName.startsWith("chromium-") ? rawName.slice("chromium-".length) : null);
      if (!userUuid || !UUID_REGEX.test(userUuid)) continue;

      const normalizedUuid = userUuid.toLowerCase();
      const lastSeen = this.lastActivity.get(normalizedUuid) ?? c.Created * 1000;
      if (now - lastSeen > this.idleTimeoutMs) {
        console.log(
          `[DockerManager] Stopping idle Chromium container ${rawName} (inactive for ${Math.round((now - lastSeen) / 60000)} min).`,
        );
        await this.stop(normalizedUuid).catch((err) => {
          console.error(`[DockerManager] Failed stopping idle container ${rawName}:`, err.message);
        });
      }
    }
  }

  async pullImage() {
    if (this.isPullingImage) {
      while (this.isPullingImage) {
        await new Promise((r) => setTimeout(r, 1000));
      }
      return;
    }

    this.isPullingImage = true;
    console.log(`[DockerManager] Pulling latest Chromium image: ${this.image}...`);
    try {
      await new Promise((resolve, reject) => {
        this.docker.pull(this.image, (pullErr, stream) => {
          if (pullErr) return reject(pullErr);
          this.docker.modem.followProgress(stream, (progressErr) =>
            progressErr ? reject(progressErr) : resolve(),
          );
        });
      });
      this.imagePulled = true;
      this.imageUpdateAvailable = false;
      this.lastImageCheck = Date.now();
      console.log(`[DockerManager] Successfully updated Chromium image: ${this.image}`);
    } finally {
      this.isPullingImage = false;
    }
  }

  async checkForImageUpdate(force = true) {
    const now = Date.now();
    if (!force && this.lastImageCheck && now - this.lastImageCheck < 60 * 1000) {
      return { updateAvailable: this.imageUpdateAvailable };
    }
    this.lastImageCheck = now;

    try {
      let localInspect;
      try {
        localInspect = await this.docker.getImage(this.image).inspect();
        this.imagePulled = true;
      } catch (err) {
        if (err?.statusCode === 404) {
          this.imagePulled = false;
          this.imageUpdateAvailable = true;
          return { updateAvailable: true, reason: "Local image not present" };
        }
        throw err;
      }

      const distData = await new Promise((resolve, reject) => {
        this.docker.modem.dial(
          {
            path: `/distribution/${this.image}/json`,
            method: "GET",
            statusCodes: { 200: true },
          },
          (err, data) => (err ? reject(err) : resolve(data)),
        );
      });

      const remoteDigest = distData?.Descriptor?.digest;
      if (!remoteDigest) {
        return { updateAvailable: this.imageUpdateAvailable };
      }

      const localRepoDigests = localInspect.RepoDigests || [];
      const isUpToDate = localRepoDigests.some((rd) => rd.includes(remoteDigest));

      this.imageUpdateAvailable = !isUpToDate;

      return {
        updateAvailable: this.imageUpdateAvailable,
        remoteDigest,
      };
    } catch (err) {
      console.warn(`[DockerManager] Could not verify remote image status: ${err.message}`);
      return { updateAvailable: !this.imagePulled, error: err.message };
    }
  }

  async ensureImage() {
    console.log(`[DockerManager] Checking for Chromium image updates before launching container...`);
    const updateCheck = await this.checkForImageUpdate(true);
    if (updateCheck?.updateAvailable || !this.imagePulled) {
      console.log(
        `[DockerManager] Newer Chromium image found (or local image missing). Pulling before creating container...`,
      );
      await this.pullImage();
    } else {
      console.log(`[DockerManager] Chromium image is up to date.`);
    }
  }

  async findContainer(userUuid) {
    const name = this.getContainerName(userUuid);
    const container = this.docker.getContainer(name);
    try {
      const info = await container.inspect();
      return { container, info };
    } catch (err) {
      if (err?.statusCode === 404) return null;
      throw err;
    }
  }

  hasSavedData(userUuid) {
    const dir = this.getUserVolumeDir(userUuid);
    return fs.existsSync(dir);
  }

  getHostPort(containerInfo) {
    const bindings = containerInfo.NetworkSettings?.Ports?.["3000/tcp"];
    return bindings?.[0]?.HostPort ? Number(bindings[0].HostPort) : null;
  }

  getContainerIpOnUserNetwork(containerInfo, userUuid) {
    const netName = this.getUserNetworkName(userUuid);
    return containerInfo.NetworkSettings?.Networks?.[netName]?.IPAddress || null;
  }

  async isPortReady(userUuid, containerInfo) {
    const validUuid = this.assertValidUuid(userUuid);
    let targetUrl = null;

    if (this.isDockerMode) {
      const ip = this.getContainerIpOnUserNetwork(containerInfo, validUuid);
      targetUrl = ip ? `http://${ip}:3000/` : `http://${this.getContainerName(validUuid)}:3000/`;
    } else {
      const port = this.getHostPort(containerInfo);
      targetUrl = port ? `http://${this.proxyHost}:${port}/` : null;
    }

    if (!targetUrl) return false;

    const creds = this.sessionCredentials.get(validUuid);
    const headers = creds ? { Authorization: creds.authHeader } : {};

    try {
      const res = await fetch(targetUrl, {
        headers,
        signal: AbortSignal.timeout(2000),
      });
      return res.status >= 200 && res.status < 500 && res.status !== 401;
    } catch {
      return false;
    }
  }

  async getStatus(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);
    const found = await this.findContainer(validUuid);
    const hasData = this.hasSavedData(validUuid);

    if (!found) {
      return {
        status: hasData ? "stopped" : "not_created",
        hasSavedData: hasData,
        ready: false,
      };
    }

    const isRunning = Boolean(found.info.State?.Running);
    if (!isRunning || !this.sessionCredentials.has(validUuid)) {
      return {
        status: "stopped",
        hasSavedData: hasData,
        ready: false,
      };
    }

    const ready = await this.isPortReady(validUuid, found.info);

    return {
      status: ready ? "running" : "starting",
      hasSavedData: hasData,
      ready,
    };
  }

  async waitForReady(userUuid, timeoutMs = 90000) {
    const validUuid = this.assertValidUuid(userUuid);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = await this.findContainer(validUuid);
      if (found && found.info.State?.Running) {
        if (await this.isPortReady(validUuid, found.info)) {
          return { ready: true };
        }
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("Chromium container started, but did not become responsive in time.");
  }

  async countActiveChromiumContainers() {
    const rawContainers = await this.docker.listContainers({ all: false });
    return rawContainers.filter((c) => {
      const rawName = (c.Names?.[0] || "").replace(/^\//, "");
      return rawName.startsWith("chromium-") || Boolean(c.Labels?.["carbon.user-uuid"]);
    }).length;
  }

  async start(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);

    return this.withLock(validUuid, async () => {
      let found = await this.findContainer(validUuid);

      // If already running with active in-memory session credentials, reuse it
      if (found && found.info.State?.Running && this.sessionCredentials.has(validUuid)) {
        await this.waitForReady(validUuid);
        this.touchActivity(validUuid);
        return {
          status: "running",
          hasSavedData: true,
          ready: true,
        };
      }

      // Enforce max concurrent active Chromium containers limit
      const activeCount = await this.countActiveChromiumContainers();
      const alreadyRunning = Boolean(found?.info?.State?.Running);
      if (!alreadyRunning && activeCount >= this.maxActiveContainers) {
        const err = new Error(
          `Maximum concurrent workspace capacity (${this.maxActiveContainers}) has been reached. Please try again shortly.`,
        );
        err.statusCode = 429;
        err.userMessage = err.message;
        throw err;
      }

      await this.ensureImage();

      // Ensure local bind directory exists
      const userVolumeDir = this.getUserVolumeDir(validUuid);
      try {
        await fs.promises.mkdir(userVolumeDir, { recursive: true });
      } catch (err) {
        if (err?.code === "EACCES") {
          console.error(
            `[DockerManager] Permission denied creating ${userVolumeDir}. Ensure ./volumes is owned by UID 1000:1000 (e.g. 'sudo chown -R 1000:1000 ./volumes').`,
          );
        }
        throw err;
      }

      // Remove any stale, stopped, or orphaned container (e.g. after backend restart without credentials)
      if (found) {
        if (found.info.State?.Running) {
          try {
            await found.container.stop({ t: 10 });
          } catch (err) {
            if (err?.statusCode !== 304 && err?.statusCode !== 404) throw err;
          }
        }
        try {
          await found.container.remove({ force: true });
        } catch (err) {
          if (err?.statusCode !== 404) throw err;
        }
      }

      // Generate cryptographic per-session Basic Auth credentials for the container UI
      const sessionPassword = crypto.randomBytes(24).toString("hex");
      const authHeader = `Basic ${Buffer.from(`carbon:${sessionPassword}`).toString("base64")}`;
      this.sessionCredentials.set(validUuid, {
        username: "carbon",
        password: sessionPassword,
        authHeader,
      });

      const binds = [`${this.getUserHostVolumeDir(validUuid)}:/config`];
      const env = [
        "PUID=1000",
        "PGID=1000",
        `TZ=${process.env.TZ || "UTC"}`,
        "CUSTOM_USER=carbon",
        `PASSWORD=${sessionPassword}`,
        "START_DOCKER=false",
        "DISABLE_IPV6=true",
      ];

      const hostConfig = {
        Binds: binds,
        Memory: this.memoryBytes,
        MemorySwap: this.memoryBytes,
        NanoCpus: this.nanoCpus,
        PidsLimit: this.pidsLimit,
        ShmSize: 1024 * 1024 * 1024,
        CapDrop: ["ALL"],
        CapAdd: ["CHOWN", "DAC_OVERRIDE", "FOWNER", "KILL", "SETGID", "SETUID"],
        SecurityOpt: ["no-new-privileges:true"],
        RestartPolicy: { Name: "no" },
      };

      try {
        if (this.isDockerMode) {
          // Isolate container onto its own internal-only Docker network (NO route to LAN or WAN)
          const userNetName = await this.ensureUserNetwork(validUuid);
          hostConfig.NetworkMode = userNetName;

          const proxyUrl = `http://egress-proxy:${this.egressProxyPort}`;
          env.push(
            `HTTP_PROXY=${proxyUrl}`,
            `HTTPS_PROXY=${proxyUrl}`,
            `ALL_PROXY=${proxyUrl}`,
            `http_proxy=${proxyUrl}`,
            `https_proxy=${proxyUrl}`,
            "NO_PROXY=localhost,127.0.0.1",
            "no_proxy=localhost,127.0.0.1",
            `CHROME_CLI=--proxy-server=${proxyUrl} --disable-quic`,
          );

          // Mount read-only Chromium managed security policy
          if (this.hostChromiumPolicyPath) {
            binds.push(
              `${this.hostChromiumPolicyPath}:/etc/chromium/policies/managed/carbon-policy.json:ro`,
            );
          }
        } else {
          // Local non-Docker development mode fallback
          hostConfig.Dns = this.dnsServers;
          hostConfig.PortBindings = {
            "3000/tcp": [{ HostIp: "127.0.0.1", HostPort: "" }],
          };
        }

        const containerInstance = await this.docker.createContainer({
          Image: this.image,
          name: this.getContainerName(validUuid),
          Labels: {
            "carbon.project": "carbon-labs",
            "carbon.user-uuid": validUuid,
          },
          Env: env,
          ExposedPorts: { "3000/tcp": {} },
          HostConfig: hostConfig,
        });
        await containerInstance.start();

        await this.waitForReady(validUuid);
        this.touchActivity(validUuid);
        return {
          status: "running",
          hasSavedData: true,
          ready: true,
        };
      } catch (err) {
        // Roll back container and isolated network on startup failure
        this.sessionCredentials.delete(validUuid);
        const failed = await this.findContainer(validUuid).catch(() => null);
        if (failed) {
          await failed.container.remove({ force: true }).catch(() => {});
        }
        await this.cleanupUserNetwork(validUuid).catch(() => {});
        throw err;
      }
    });
  }

  async stop(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);
    return this.withLock(validUuid, async () => {
      const found = await this.findContainer(validUuid);
      if (found) {
        if (found.info.State?.Running) {
          try {
            await found.container.stop({ t: 10 });
          } catch (err) {
            if (err?.statusCode !== 304 && err?.statusCode !== 404) throw err;
          }
        }
        try {
          await found.container.remove({ force: true });
        } catch (err) {
          if (err?.statusCode !== 404) throw err;
        }
      }
      this.sessionCredentials.delete(validUuid);
      this.lastActivity.delete(validUuid);
      await this.cleanupUserNetwork(validUuid);

      return {
        status: "stopped",
        hasSavedData: this.hasSavedData(validUuid),
        ready: false,
      };
    });
  }

  async stopAllActiveContainers() {
    if (this.idleReaperTimer) {
      clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = null;
    }

    try {
      const rawContainers = await this.docker.listContainers({ all: true });
      const activeChromium = rawContainers.filter((c) => {
        const rawName = (c.Names?.[0] || "").replace(/^\//, "");
        return rawName.startsWith("chromium-") || Boolean(c.Labels?.["carbon.user-uuid"]);
      });

      if (activeChromium.length > 0) {
        console.log(
          `[DockerManager] Gracefully saving and deleting ${activeChromium.length} browser container(s)...`,
        );

        await Promise.allSettled(
          activeChromium.map(async (c) => {
            const container = this.docker.getContainer(c.Id);
            const name = (c.Names?.[0] || "").replace(/^\//, "");
            const uuid = c.Labels?.["carbon.user-uuid"] || name.replace(/^chromium-/, "");
            try {
              if (c.State === "running") {
                await container.stop({ t: 10 });
              }
              await container.remove({ force: true });
              console.log(`[DockerManager] Saved and removed container: ${name}`);
            } catch (err) {
              if (err?.statusCode !== 304 && err?.statusCode !== 404) {
                console.error(`[DockerManager] Error stopping/removing ${name}:`, err);
              }
            } finally {
              if (UUID_REGEX.test(uuid)) {
                this.sessionCredentials.delete(uuid.toLowerCase());
                this.lastActivity.delete(uuid.toLowerCase());
                await this.cleanupUserNetwork(uuid);
              }
            }
          }),
        );
        console.log(
          "[DockerManager] All active user browser containers have been saved and removed.",
        );
      }

      await this.cleanupOrphanedUserNetworks();
    } catch (err) {
      console.error("[DockerManager] Error during shutdown container sweep:", err);
    }
  }

  async remove(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);
    return this.withLock(validUuid, async () => {
      const found = await this.findContainer(validUuid);
      if (found) {
        if (found.info.State?.Running) {
          try {
            await found.container.stop({ t: 10 });
          } catch (err) {
            if (err?.statusCode !== 304 && err?.statusCode !== 404) throw err;
          }
        }
        try {
          await found.container.remove({ force: true });
        } catch (err) {
          if (err?.statusCode !== 404) throw err;
        }
      }

      this.sessionCredentials.delete(validUuid);
      this.lastActivity.delete(validUuid);
      await this.cleanupUserNetwork(validUuid);

      // Delete the validated bind directory for this user
      const userVolumeDir = this.getUserVolumeDir(validUuid);
      try {
        await fs.promises.rm(userVolumeDir, { recursive: true, force: true });
      } catch (err) {
        console.error(`[DockerManager] Could not remove volume dir ${userVolumeDir}:`, err);
      }

      return {
        status: "not_created",
        hasSavedData: false,
        ready: false,
      };
    });
  }

  async getProxyInfo(userUuid) {
    const validUuid = this.assertValidUuid(userUuid);
    const found = await this.findContainer(validUuid);
    if (!found || !found.info.State?.Running) return null;

    const creds = this.sessionCredentials.get(validUuid);
    if (!creds) return null;

    this.touchActivity(validUuid);

    if (this.isDockerMode) {
      const ip = this.getContainerIpOnUserNetwork(found.info, validUuid);
      const target = ip ? `http://${ip}:3000` : `http://${this.getContainerName(validUuid)}:3000`;
      return { target, authHeader: creds.authHeader };
    }

    const port = this.getHostPort(found.info);
    if (!port) return null;
    return { target: `http://${this.proxyHost}:${port}`, authHeader: creds.authHeader };
  }

  async getDockerStats(usersMap = {}) {
    let rawContainers = [];
    try {
      rawContainers = await this.docker.listContainers({ all: true });
    } catch (err) {
      console.error("[DockerManager] Error listing containers:", err);
    }

    const coreServices = new Set([
      "carbon-mongo",
      "carbon-backend",
      "carbon-frontend",
      "carbon-socket-proxy",
      "carbon-egress-proxy",
    ]);
    const coreLabels = new Set(["mongo", "backend", "frontend", "socket-proxy", "egress-proxy"]);

    const filteredContainers = rawContainers
      .filter((c) => {
        const rawName = (c.Names?.[0] || "").replace(/^\//, "");
        const isCoreService =
          coreServices.has(rawName) || coreLabels.has(c.Labels?.["carbon.service"]);
        const isChromium =
          rawName.startsWith("chromium-") || Boolean(c.Labels?.["carbon.user-uuid"]);

        return isCoreService || isChromium;
      })
      .map((c) => {
        const rawName = (c.Names?.[0] || "").replace(/^\//, "");
        const isCoreService =
          coreServices.has(rawName) || coreLabels.has(c.Labels?.["carbon.service"]);
        const userUuid =
          c.Labels?.["carbon.user-uuid"] ||
          (isCoreService ? null : rawName.replace(/^chromium-/, ""));

        let serviceType = "User Browser";
        let owner = userUuid ? usersMap[userUuid] || "Unknown User" : "System";

        if (rawName.includes("mongo") || c.Labels?.["carbon.service"] === "mongo") {
          serviceType = "Database (MongoDB)";
          owner = "Core Service";
        } else if (rawName.includes("socket-proxy") || c.Labels?.["carbon.service"] === "socket-proxy") {
          serviceType = "Docker Socket Proxy";
          owner = "Security Service";
        } else if (rawName.includes("egress-proxy") || c.Labels?.["carbon.service"] === "egress-proxy") {
          serviceType = "Egress Firewall Proxy";
          owner = "Security Service";
        } else if (rawName.includes("backend") || c.Labels?.["carbon.service"] === "backend") {
          serviceType = "Backend API";
          owner = "Core Service";
        } else if (rawName.includes("frontend") || c.Labels?.["carbon.service"] === "frontend") {
          serviceType = "Frontend (Nginx)";
          owner = "Core Service";
        }

        const portsDesc =
          c.Ports?.map((p) =>
            p.PublicPort ? `${p.PublicPort}:${p.PrivatePort}` : `${p.PrivatePort}/tcp`,
          ).join(", ") || "—";

        return {
          id: c.Id.slice(0, 12),
          name: rawName,
          serviceType,
          isCoreService,
          userUuid,
          username: owner,
          state: c.State,
          status: c.Status,
          port: portsDesc,
          created: new Date(c.Created * 1000).toISOString(),
        };
      });

    const volumes = [];
    if (fs.existsSync(this.volumesDir)) {
      try {
        const entries = await fs.promises.readdir(this.volumesDir, { withFileTypes: true });
        for (const entry of entries) {
          if (entry.isDirectory() && UUID_REGEX.test(entry.name)) {
            const userUuid = entry.name;
            const fullPath = path.join(this.volumesDir, userUuid);
            const stats = await fs.promises.stat(fullPath);
            volumes.push({
              userUuid,
              username: usersMap[userUuid] || "Unknown / Deleted User",
              createdAt: stats.birthtime.toISOString(),
              updatedAt: stats.mtime.toISOString(),
            });
          }
        }
      } catch (err) {
        console.error("[DockerManager] Error reading volumes directory:", err);
      }
    }

    return {
      containers: filteredContainers,
      volumes,
      summary: {
        totalContainers: filteredContainers.length,
        runningContainers: filteredContainers.filter((c) => c.state === "running").length,
        totalVolumes: volumes.length,
      },
      imageInfo: {
        image: this.image,
        updateAvailable: this.imageUpdateAvailable,
        lastChecked: this.lastImageCheck ? new Date(this.lastImageCheck).toISOString() : null,
      },
    };
  }
}
