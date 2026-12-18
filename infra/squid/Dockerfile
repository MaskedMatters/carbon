FROM alpine:3.21

RUN apk add --no-cache squid \
    && mkdir -p /var/log/squid /var/cache/squid /run/squid \
    && chown -R squid:squid /var/log/squid /var/cache/squid /run/squid

COPY squid.conf /etc/squid/squid.conf

USER squid

EXPOSE 3128

HEALTHCHECK --interval=15s --timeout=5s --retries=3 \
  CMD nc -z 127.0.0.1 3128 || exit 1

CMD ["squid", "-N", "-f", "/etc/squid/squid.conf"]
