---
title: "Image Attachments"
description: "Attach screenshots and images to your messages so vision-capable models can see them"
sidebar_order: 12
---

# Image Attachments

Nanocoder can send images alongside your text so a vision-capable model can look at a screenshot, a diagram, or a design mockup. Attachments are gathered as you compose a message and sent with the next prompt you submit.

## Attaching an Image

There are three ways to attach an image:

| Method | How |
|--------|-----|
| Clipboard paste | Copy an image, then press **Ctrl+V** in the input |
| Drag and drop | Drag an image file into the terminal |
| File path | Type or paste a path to an image file |

For drag-and-drop and typed paths, the path can be **quoted, unquoted, or backslash-escaped**. macOS terminals drop a dragged screenshot in as an unquoted path with escaped spaces (e.g. `Screenshot\ 2026-06-21\ at\ 10.04.32.png`) - that form is recognised without you needing to add quotes. Paths are resolved when you submit the message: each image path in your text is replaced with an `[Image #N]` placeholder and the image itself is attached, so the model receives the picture rather than a file path.

Remote `http(s)://` URLs that end in an image extension are left as plain text — they are not fetched or treated as local files.

## Managing Attachments

Clipboard images (Ctrl+V) are listed as pending attachments just above the input box:

```
[image #1: Screenshot 2026-06-21.png] [image #2: clipboard] · ctrl-x remove last
```

- **Ctrl+X** removes the most recently added attachment.
- Attachments are cleared once the message is submitted.
- Dragged or typed image paths are not pending attachments. They stay in your text until you submit, so remove one by deleting the path; Ctrl+X does not affect them.

## Images the Model Reads

Attachments are images you send. The model can also look at an image in your project on its own: when it calls `read_file` on a `.png`, `.jpg`, `.jpeg`, `.gif`, or `.webp` file, the image comes back as a picture instead of text. This lets it check a screenshot, a chart, or a design mock-up while it works.

The same formats and the **10 MB** limit apply. If the model does not accept image input, the tool result says the image was not sent. For models that no listing describes (most local models), Nanocoder still tries to send the image; if the provider refuses it, the request is retried without images.

A file that has an image extension but no image data (a Git LFS pointer, a failed download) is reported to the model as an error instead of being sent. If the provider says it could not process an image, for example because the file is damaged, Nanocoder retries without that image and leaves it out of later requests to the same model, with a note in its place.

## Supported Formats

PNG, JPEG, GIF, and WebP are accepted (`.png`, `.jpg`, `.jpeg`, `.gif`, `.webp`). Each image must be **10 MB or smaller**; larger files, and files whose contents are not one of these formats, are skipped.

Whether the image is actually understood depends on the model — attach images only when your provider/model supports vision. If a model can't accept images, it will report or error on its own.

## Clipboard Requirements by Platform

Clipboard paste (**Ctrl+V**) shells out to a platform tool to read the image. If the tool isn't installed, the paste is a no-op and a one-line note is written to the debug log naming the missing command.

| Platform | Required tool |
|----------|---------------|
| macOS | `osascript` (built in) |
| Linux (Wayland) | `wl-paste` |
| Linux (X11) | `xclip` |
| Windows | PowerShell |

On a minimal Linux container without `wl-paste` or `xclip` — common in dev containers and CI — clipboard paste won't work; attach by drag-and-drop or file path instead, or install one of the tools.

## See Also

- [Keyboard Shortcuts](keyboard-shortcuts.md) — full shortcut reference, including the image bindings.
