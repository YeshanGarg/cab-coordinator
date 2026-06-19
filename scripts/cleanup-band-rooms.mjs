#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

const API_BASE = "https://app.band.ai/api/v1";

function parseArgs(argv) {
  const args = {
    apply: false,
    keepRoomId: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--apply") {
      args.apply = true;
    } else if (token === "--keep-room" && argv[i + 1]) {
      args.keepRoomId = argv[i + 1];
      i += 1;
    }
  }

  return args;
}

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) {
    return;
  }

  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eq = trimmed.indexOf("=");
    if (eq <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

function extractRoomIds(body) {
  const data = body?.data;
  const rooms = Array.isArray(data) ? data : data?.chats ?? data?.items ?? [];
  return [...new Set(
    rooms
      .map((room) => room?.id ?? room?.chat_id ?? room?.chatId)
      .filter((id) => typeof id === "string" && id.length > 0)
  )];
}

async function fetchJson(url, options) {
  const response = await fetch(url, options);
  const text = await response.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { response, json, text };
}

async function listRooms(apiKey) {
  const { response, json, text } = await fetchJson(
    `${API_BASE}/agent/chats?page=1&page_size=200`,
    {
      method: "GET",
      headers: {
        "Content-Type": "application/json",
        "X-API-Key": apiKey,
      },
    }
  );

  if (!response.ok) {
    throw new Error(`list failed ${response.status}: ${text.slice(0, 300)}`);
  }

  return extractRoomIds(json);
}

async function tryDeleteRoom(roomId, apiKey) {
  const headers = {
    "Content-Type": "application/json",
    "X-API-Key": apiKey,
  };

  const attempts = [
    { method: "DELETE", url: `${API_BASE}/agent/chats/${roomId}` },
    { method: "POST", url: `${API_BASE}/agent/chats/${roomId}/archive` },
    { method: "DELETE", url: `${API_BASE}/agent/chats/${roomId}/messages` },
  ];

  for (const attempt of attempts) {
    try {
      const { response, text } = await fetchJson(attempt.url, {
        method: attempt.method,
        headers,
      });
      if (response.ok) {
        return { ok: true, strategy: `${attempt.method} ${attempt.url}`, status: response.status };
      }
      if (response.status === 401 || response.status === 403 || response.status === 404 || response.status === 405) {
        continue;
      }
      return {
        ok: false,
        strategy: `${attempt.method} ${attempt.url}`,
        status: response.status,
        error: text.slice(0, 200),
      };
    } catch {
      // Continue to next strategy.
    }
  }

  return { ok: false, strategy: "none", status: 0, error: "no supported delete/archive endpoint" };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  loadEnvFile(path.resolve(process.cwd(), ".env.local"));

  const keepRoomId = args.keepRoomId || process.env.BAND_CHAT_ROOM_ID;
  if (!keepRoomId) {
    throw new Error("Missing keep room id. Set BAND_CHAT_ROOM_ID or pass --keep-room <id>.");
  }

  const apiKeys = [
    process.env.BAND_USER_API_KEY,
    process.env.BAND_TRIGGER_AGENT_API_KEY,
    process.env.CAB_COORDINATOR_API_KEY,
  ].filter((v) => typeof v === "string" && v.length > 0);

  if (apiKeys.length === 0) {
    throw new Error("No API keys available. Set BAND_USER_API_KEY or BAND_TRIGGER_AGENT_API_KEY.");
  }

  let rooms = [];
  let selectedKey = "";
  for (const key of apiKeys) {
    try {
      rooms = await listRooms(key);
      selectedKey = key;
      break;
    } catch {
      // Try next key.
    }
  }

  if (!selectedKey) {
    throw new Error("Unable to list rooms with configured keys.");
  }

  const deleteCandidates = rooms.filter((id) => id !== keepRoomId);

  console.log(`keep_room=${keepRoomId}`);
  console.log(`total_rooms=${rooms.length}`);
  console.log(`delete_candidates=${deleteCandidates.length}`);

  if (!args.apply) {
    console.log("dry_run=true (pass --apply to execute)");
    for (const id of deleteCandidates) {
      console.log(`candidate=${id}`);
    }
    return;
  }

  let deleted = 0;
  let failed = 0;
  for (const roomId of deleteCandidates) {
    const result = await tryDeleteRoom(roomId, selectedKey);
    if (result.ok) {
      deleted += 1;
      console.log(`deleted=${roomId} via='${result.strategy}' status=${result.status}`);
    } else {
      failed += 1;
      console.log(`failed=${roomId} status=${result.status} detail='${result.error ?? "unknown"}'`);
    }
  }

  console.log(`done deleted=${deleted} failed=${failed}`);
}

main().catch((err) => {
  console.error(`cleanup error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
