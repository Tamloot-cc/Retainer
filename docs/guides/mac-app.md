---
title: Retainer for Mac
description: Install the Retainer menu bar app and connect it to your workspace for meeting notes.
---

Retainer for Mac requires an Apple silicon Mac running macOS 14.2 or later and a [hosted Retainer account](https://retainer.tamloot.cc/app/).

In the workspace's **Recording** settings, an admin must choose an event type under **Recordings become** and turn on **Record meetings**. If no event types are listed, create one in the workspace first. You need write access to take notes.

## Install

```sh
brew install --cask tamloot-cc/retainer/retainer-companion
```

You can also [download the signed installer](https://downloads.tamloot.cc/retainer/mac/Retainer-mac-arm64.dmg). Open the disk image and drag **Retainer** into **Applications**.

## Sign in and set permissions

1. Open **Retainer** from **Applications**. If its panel isn't showing, select the Retainer icon in the menu bar.
2. Select **Sign in**. In your browser, choose the workspace where you want your notes and approve the connection.
3. Back in Retainer, read the **Recording setup** notice. Choose whether to take notes automatically, then select **Continue**.
4. In the app's **Settings → Permissions**, allow **Microphone** and **System Audio** to capture both sides of a call. Allow **Accessibility** if you want Retainer to detect when you join supported calls.

To check for a new version, open **Settings** in the app and select **Check for updates**.
