---
"@nanocollective/nanocoder": patch
---

`fetch_url` now blocks the NAT64 local-use prefix `64:ff9b:1::/48`, Teredo addresses (`2001::/32`), and the Azure wire server address `168.63.129.16`. The wire server is rejected as an exact IPv4 address, so it is also refused when embedded in NAT64, 6to4, IPv4-compatible, IPv4-translated, or IPv4-mapped IPv6 forms. The rest of `2001::/16` such as `2001:db8::/32` and `2001:4860::/32`, and the NAT64 well-known prefix `64:ff9b::/96`, are unaffected, so public addresses in those forms still work. Closes #2694. Thanks to @mehmetalikaner.
