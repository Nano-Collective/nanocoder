---
"@nanocollective/nanocoder": patch
---

One damaged image no longer makes every later message fail. Files that only have an image extension (a Git LFS pointer, a failed download) are not sent as images, a mislabelled image is sent with its real type, and when the provider cannot process an image the request is retried without it.
