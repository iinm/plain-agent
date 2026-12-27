FROM alpine:3@sha256:deacde40308b959536d03736c06b3d40e090189155a25fe244ec5c606cf9dc2e
RUN apk add --no-cache nftables dnsmasq bind-tools iproute2 bash
COPY entrypoint.sh healthcheck.sh route-keeper.sh /
RUN chmod +x /entrypoint.sh /healthcheck.sh /route-keeper.sh
ENTRYPOINT ["/entrypoint.sh"]
