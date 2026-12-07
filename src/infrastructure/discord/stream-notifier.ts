import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  EmbedBuilder,
  PermissionFlagsBits,
  Routes,
  type Client,
} from "discord.js";
import type {
  GuildStreamSettings,
  LiveStream,
  StreamAlertMessage,
} from "../../domain/entities/stream.js";
import type { StreamNotifierPort } from "../../domain/ports/stream-notifier.js";
import type { LoggerPort } from "../../domain/ports/logger.js";

export const LIVE_EMBED_COLOR = 0x9146ff;
export const ENDED_EMBED_COLOR = 0x4f545c;

const packageJson = JSON.parse(
  readFileSync(new URL("../../../package.json", import.meta.url), "utf8"),
) as { version: string };

const PREVIEW_FILE_PATTERN = /^preview(?:-[0-9a-f]{16})?\.jpg$/;
const DISCORD_CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const THUMBNAIL_TIMEOUT_MS = 10_000;

export function thumbnailFileName(bytes: Buffer): string {
  return `preview-${createHash("sha256").update(bytes).digest("hex").slice(0, 16)}.jpg`;
}

const PREVIEW_RETRIES = 6;
const PREVIEW_RETRY_DELAY_MS = 15_000;

type ThumbnailResult =
  | { kind: "ready"; bytes: Buffer }
  | { kind: "pending" }
  | { kind: "failed" };

async function downloadThumbnail(
  url: string,
  fetchFn: typeof fetch,
  logger: LoggerPort,
): Promise<ThumbnailResult> {
  try {
    const response = await fetchFn(url, { signal: AbortSignal.timeout(THUMBNAIL_TIMEOUT_MS) });
    if (!response.ok || response.url.includes("404_preview")) return { kind: "pending" };
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.startsWith("image/")) {
      logger.warn(`Twitch preview is not an image (${contentType || "no content-type"})`);
      return { kind: "failed" };
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length === 0) {
      logger.warn("Twitch preview came back empty");
      return { kind: "failed" };
    }
    return { kind: "ready", bytes };
  } catch (error) {
    logger.warn(`Could not download Twitch preview: ${errorMessage(error)}`);
    return { kind: "failed" };
  }
}

async function waitForThumbnail(
  url: string,
  fetchFn: typeof fetch,
  sleep: (milliseconds: number) => Promise<void>,
  logger: LoggerPort,
): Promise<ThumbnailResult> {
  let result = await downloadThumbnail(url, fetchFn, logger);
  for (let attempt = 0; attempt < PREVIEW_RETRIES && result.kind === "pending"; attempt += 1) {
    await sleep(PREVIEW_RETRY_DELAY_MS);
    result = await downloadThumbnail(url, fetchFn, logger);
  }
  return result;
}

export function createDiscordStreamNotifier(
  client: Client,
  logger: LoggerPort,
  options: {
    showViewerCount?: boolean;
    fetchFn?: typeof fetch;
    sleep?: (milliseconds: number) => Promise<void>;
  } = {},
): StreamNotifierPort {
  const fetchFn = options.fetchFn ?? fetch;
  const sleep = options.sleep ?? ((milliseconds: number) => new Promise<void>((resolve) => {
    setTimeout(resolve, milliseconds);
  }));

  async function refreshAlertPreview(
    alert: StreamAlertMessage,
    bytes: Buffer,
    fileName: string,
  ): Promise<void> {
    const channel = await client.channels.fetch(alert.channelId);
    if (!channel || !channel.isTextBased() || !("messages" in channel)) {
      throw new Error(`Configured Discord channel ${alert.channelId} is unavailable or cannot hold messages`);
    }
    if (!("guildId" in channel) || channel.guildId !== alert.guildId) {
      throw new Error(`Configured Discord channel ${alert.channelId} does not belong to guild ${alert.guildId}`);
    }
    const user = client.user;
    if (user && "permissionsFor" in channel
      && !channel.permissionsFor(user)?.has(PermissionFlagsBits.AttachFiles)) {
      logger.warn(`Missing Attach Files permission in channel ${alert.channelId}; cannot refresh the preview of alert ${alert.messageId}`);
      return;
    }
    const message = await channel.messages.fetch({ message: alert.messageId, force: true });
    const embed = message.embeds[0];
    if (!embed) {
      logger.warn(`Alert message ${alert.messageId} in channel ${alert.channelId} has no embed to refresh`);
      return;
    }
    const current = embed.toJSON();
    if (postedPreviewFileName(current.image?.url) === fileName) return;
    await client.rest.patch(Routes.channelMessage(alert.channelId, alert.messageId), {
      body: {
        embeds: [{ ...current, image: { url: `attachment://${fileName}` } }],
        attachments: [{ id: 0, filename: fileName }],
      },
      files: [{ name: fileName, data: bytes, contentType: "image/jpeg" }],
    });
    logger.info(`Refreshed the live preview of alert ${alert.messageId} in guild ${alert.guildId}`);
  }

  return {
    async notify({ guildId, channelId, stream }) {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !channel.isTextBased() || !("send" in channel)) {
        throw new Error(`Configured Discord channel ${channelId} is unavailable or cannot receive messages`);
      }
      if (!("guildId" in channel) || channel.guildId !== guildId) {
        throw new Error(`Configured Discord channel ${channelId} does not belong to guild ${guildId}`);
      }
      const embed = buildStreamEmbed(stream, { showViewerCount: options.showViewerCount });
      const user = client.user;
      const canAttach = !user || !("permissionsFor" in channel)
        || (channel.permissionsFor(user)?.has(PermissionFlagsBits.AttachFiles) ?? false);
      if (!canAttach) logger.warn(`Missing Attach Files permission in channel ${channelId}; posting alert with the image URL`);
      const preview: ThumbnailResult = stream.thumbnailUrl && canAttach
        ? await waitForThumbnail(stream.thumbnailUrl, fetchFn, sleep, logger)
        : { kind: "failed" };
      const thumbnail = preview.kind === "ready" ? preview.bytes : undefined;
      const thumbnailName = thumbnail ? thumbnailFileName(thumbnail) : null;
      if (thumbnail && thumbnailName) {
        embed.setImage(`attachment://${thumbnailName}`);
      } else if (preview.kind === "pending") {
        embed.setImage(null);
        logger.warn(`Twitch preview for ${stream.broadcasterLogin} was not ready after ${PREVIEW_RETRIES} retries; posting alert without image`);
      }
      const message = await channel.send({
        content: `@everyone, **${stream.broadcasterLogin}** está ahora en directo: ${stream.url}`,
        embeds: [embed],
        ...(thumbnail && thumbnailName ? { files: [{ attachment: thumbnail, name: thumbnailName }] } : {}),
        allowedMentions: { parse: ["everyone"] },
      });
      logger.info(`Posted Twitch live alert for ${stream.broadcasterLogin} in guild ${guildId}`);
      return { messageId: message.id };
    },
    async refreshPreviews({ stream, alerts }) {
      if (!stream.thumbnailUrl || alerts.length === 0) return;
      const preview = await downloadThumbnail(stream.thumbnailUrl, fetchFn, logger);
      if (preview.kind !== "ready") return;
      const fileName = thumbnailFileName(preview.bytes);
      for (const alert of alerts) {
        try {
          await refreshAlertPreview(alert, preview.bytes, fileName);
        } catch (error) {
          logger.warn(
            `Could not refresh the preview of Twitch alert ${alert.messageId}: ${errorMessage(error)}`,
          );
        }
      }
    },
    async markStreamEnded({ guildId, channelId, messageId }) {
      const channel = await client.channels.fetch(channelId);
      if (!channel || !channel.isTextBased() || !("messages" in channel)) {
        throw new Error(`Configured Discord channel ${channelId} is unavailable or cannot hold messages`);
      }
      if (!("guildId" in channel) || channel.guildId !== guildId) {
        throw new Error(`Configured Discord channel ${channelId} does not belong to guild ${guildId}`);
      }
      const message = await channel.messages.fetch({ message: messageId, force: true });
      const embed = message.embeds[0];
      if (!embed) {
        logger.warn(`Alert message ${messageId} in channel ${channelId} has no embed to mark as ended`);
        return;
      }
      const ended = { ...embed.toJSON(), color: ENDED_EMBED_COLOR };
      const previewFileName = postedPreviewFileName(ended.image?.url);
      await message.edit({
        embeds: [previewFileName ? { ...ended, image: { url: `attachment://${previewFileName}` } } : ended],
      });
      logger.info(`Marked Twitch live alert ${messageId} as ended in guild ${guildId}`);
    },
  };
}

export async function validateDiscordChannels(
  client: Client,
  guilds: readonly GuildStreamSettings[],
  logger: LoggerPort,
): Promise<void> {
  for (const guild of guilds) {
    try {
      const channel = await client.channels.fetch(guild.alertChannelId);
      if (!channel || !channel.isTextBased() || !("send" in channel)) {
        throw new Error("channel is missing or cannot receive messages");
      }
      if (!("guildId" in channel) || channel.guildId !== guild.guildId) {
        throw new Error(`channel belongs to guild ${"guildId" in channel ? channel.guildId : "unknown"}, not ${guild.guildId}`);
      }

      const user = client.user;
      if (user && "permissionsFor" in channel) {
        const permissions = channel.permissionsFor(user);
        if (
          !permissions?.has(PermissionFlagsBits.ViewChannel)
          || !permissions.has(PermissionFlagsBits.SendMessages)
          || !permissions.has(PermissionFlagsBits.EmbedLinks)
        ) {
          throw new Error("missing View Channel, Send Messages, or Embed Links permission");
        }
      }

      if (user && "permissionsFor" in channel && !channel.permissionsFor(user)?.has(PermissionFlagsBits.AttachFiles)) {
        logger.warn(`Discord alert channel ${guild.alertChannelId} lacks Attach Files: previews will be hotlinked and vanish when the alert is marked as ended`);
      }

      logger.info(`Validated Discord alert channel ${guild.alertChannelId} for guild ${guild.guildId}`);
    } catch (error) {
      logger.error(
        `Discord alert channel ${guild.alertChannelId} for guild ${guild.guildId} is not usable: ${errorMessage(error)}`,
      );
    }
  }
}

function postedPreviewFileName(url: string | undefined): string | null {
  if (!url) return null;
  if (url.startsWith("attachment://")) {
    const name = url.slice("attachment://".length);
    return PREVIEW_FILE_PATTERN.test(name) ? name : null;
  }
  try {
    const { hostname, pathname } = new URL(url);
    if (!DISCORD_CDN_HOSTS.has(hostname) || !pathname.includes("/attachments/")) return null;
    const name = pathname.split("/").pop() ?? "";
    return PREVIEW_FILE_PATTERN.test(name) ? name : null;
  } catch {
    return null;
  }
}

export function buildStreamEmbed(
  stream: LiveStream,
  options: { showViewerCount?: boolean } = {},
): EmbedBuilder {
  const description = [`🎮 **Categoría:** ${stream.categoryName || "Sin categoría"}`];
  if (options.showViewerCount === true) {
    description.push(`👁️ **Espectadores:** ${stream.viewerCount}`);
  }

  const embed = new EmbedBuilder()
    .setColor(LIVE_EMBED_COLOR)
    .setAuthor({
      name: stream.broadcasterName,
      ...(stream.profileImageUrl ? { iconURL: stream.profileImageUrl } : {}),
    })
    .setTitle(stream.title || "Directo en curso")
    .setURL(stream.url)
    .setDescription(description.join("\n"))
    .setFooter({ text: `Announcements v${packageJson.version} · por @jonatanfp_ 💜` });

  if (stream.thumbnailUrl) embed.setImage(stream.thumbnailUrl);
  return embed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
