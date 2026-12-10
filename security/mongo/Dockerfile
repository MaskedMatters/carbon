FROM mongo:7

COPY entrypoint.sh /usr/local/bin/carbon-mongo-entrypoint.sh
RUN chmod +x /usr/local/bin/carbon-mongo-entrypoint.sh

ENTRYPOINT ["/usr/local/bin/carbon-mongo-entrypoint.sh"]
CMD ["mongod", "--auth"]
