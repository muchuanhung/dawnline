#!/usr/bin/env bash
# Make outbound IPv4 to the internet fail fast on a host without a public IPv4.
# See backend/docs/deploy-spot-ipv6.md.
#
# Without a public IPv4, packets to internet IPv4 addresses are silently dropped by the VPC,
# so a client that tries IPv4 first waits for a full connect timeout. Python in the containers
# does exactly that: the containers only have a ULA IPv6 address, which getaddrinfo ranks
# below IPv4. Rejecting with ICMP makes connect() fail at once and the client moves on to the
# AAAA record (dual-stack endpoints, Docker Hub, Google, Cloudflare all have one).
#
# Allowed: replies to existing connections, loopback, link-local (IMDS, Amazon DNS and
# Time Sync on 169.254.169.x), and private ranges (VPC, Docker networks).
#
# Installed as /usr/local/sbin/dawnline-ipv4-egress, run by dawnline-ipv4-egress.service.
#   dawnline-ipv4-egress apply   # add the rules (idempotent)
#   dawnline-ipv4-egress remove  # take them out again (back to normal IPv4 behaviour)
set -euo pipefail

CHAIN=DAWNLINE-V4-EGRESS

remove() {
  while iptables -D OUTPUT -j "$CHAIN" 2>/dev/null; do :; done
  while iptables -D DOCKER-USER -j "$CHAIN" 2>/dev/null; do :; done
  iptables -F "$CHAIN" 2>/dev/null || true
  iptables -X "$CHAIN" 2>/dev/null || true
}

apply() {
  remove
  iptables -N "$CHAIN"
  iptables -A "$CHAIN" -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
  for net in 127.0.0.0/8 169.254.0.0/16 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16; do
    iptables -A "$CHAIN" -d "$net" -j RETURN
  done
  iptables -A "$CHAIN" -j REJECT --reject-with icmp-net-unreachable

  # Containers first: DOCKER-USER exists only once dockerd has started (the unit orders
  # after docker.service); if it is missing, nothing is blocked yet.
  iptables -I DOCKER-USER 1 -j "$CHAIN"
  # Host processes (SSM agent, apt, snap).
  iptables -I OUTPUT 1 -j "$CHAIN"
}

case ${1:-} in
  apply) apply ;;
  remove) remove ;;
  *) echo "usage: $0 apply|remove" >&2; exit 2 ;;
esac
