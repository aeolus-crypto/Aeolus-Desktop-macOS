#!/bin/sh
# Prints the SHA-256 SPKI pin (base64) of each self-signed node in core/nodes.js PINS, as the
# gateway computes it. Run it from a network you trust (not café Wi-Fi), ideally twice from two
# different networks, compare with the node operator's published key, then paste into PINS.
set -eu
for hp in remote-node.zephyrprotocol.com:17767 nodes.hashvault.pro:17767; do
  host=${hp%:*}
  pin=$(openssl s_client -connect "$hp" -servername "$host" </dev/null 2>/dev/null \
    | openssl x509 -pubkey -noout | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | openssl base64)
  echo "'$hp': ['$pin'],"
done
