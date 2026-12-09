FROM alpine:3.21

RUN apk add --no-cache squid && \
    mkdir -p /var/log/squid /var/cache/squid /run/squid && \
    chown -R squid:squid /var/log/squid /var/cache/squid /run/squid

COPY squid.conf /etc/squid/squid.conf
RUN chown squid:squid /etc/squid/squid.conf && chmod 644 /etc/squid/squid.conf

USER squid

EXPOSE 3128

CMD ["squid", "-N", "-f", "/etc/squid/squid.conf"]
