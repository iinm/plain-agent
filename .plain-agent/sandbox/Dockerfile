FROM node:lts-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e

RUN apt update && apt install -y \
      busybox bash \
      nftables dnsmasq dnsutils \
      ripgrep fd-find jq \
      git tmux \
    && bash -c 'ln -s $(which fdfind) /usr/local/bin/fd'

# plain-sandbox remaps the home directory owner without DAC override capabilities.
RUN chmod 0755 /home/node
USER node:node
