import { app, protocol } from "electron";
import { randomUUID } from "crypto";
import { mkdirSync, writeFileSync } from "fs";
import { readFile } from "fs/promises";
import { join } from "path";

/** Pages an agent drew with `show_visual`, served to sandboxed frames in the chat. */
export const VISUAL_SCHEME = "workbench-visual";

// Inline code and the common CDNs only. The page may not call out anywhere else.
const VISUAL_CSP = [
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com",
  "style-src 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net https://cdnjs.cloudflare.com https://unpkg.com",
  "font-src https://fonts.gstatic.com data:",
  "img-src data: blob:",
].join("; ");

// Reports the page height so the chat can size the frame to fit.
// A page taller than the frame by the same amount after a resize is sized from the frame (100vh): growing it more never ends.
const SIZER = `<script>(function(){var seen=0,over=0;function send(){var height=Math.ceil(document.documentElement.scrollHeight),extra=height-innerHeight;if(extra>0&&extra===over&&innerHeight!==seen)return;seen=innerHeight;over=extra;parent.postMessage({type:'workbench-visual-height',height:height},'*')}new ResizeObserver(send).observe(document.documentElement);addEventListener('load',send);send()})()</script>`;

const ID = /^[0-9a-f-]{36}$/;

function visualsDir(): string {
  return join(app.getPath("userData"), "workbench", "visuals");
}

export function visualSchemePrivilege(): {
  scheme: string;
  privileges: { standard: boolean; secure: boolean };
} {
  return {
    scheme: VISUAL_SCHEME,
    privileges: { standard: true, secure: true },
  };
}

/** Store the page and return the fenced block the chat renders as a frame. */
export function saveVisual(html: string, title?: string): string {
  const id = randomUUID();
  mkdirSync(visualsDir(), { recursive: true });
  writeFileSync(join(visualsDir(), `${id}.html`), html, "utf8");
  return `\n\n\`\`\`visual\n${JSON.stringify({ id, title: title?.trim() || undefined })}\n\`\`\`\n\n`;
}

export function attachVisualProtocol(): void {
  protocol.handle(VISUAL_SCHEME, async (request) => {
    const id = new URL(request.url).pathname.replace(/^\/+/, "");
    if (!ID.test(id)) return new Response("Not found", { status: 404 });
    let html: string;
    try {
      html = await readFile(join(visualsDir(), `${id}.html`), "utf8");
    } catch {
      return new Response("This visual is no longer on disk.", { status: 404 });
    }
    return new Response(html + SIZER, {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy": VISUAL_CSP,
      },
    });
  });
}

type Presenter = (chatId: string, html: string, title?: string) => Promise<void>;

let presenter: Presenter | null = null;

// Handed over by grok.ts, which owns the turns: importing it from the MCP server would close an import cycle.
export function registerVisualPresenter(present: Presenter): void {
  presenter = present;
}

/** Put a page an agent drew into its chat. Resolves once the page is in. */
export async function showVisual(chatId: string, html: string, title?: string): Promise<void> {
  if (!presenter) throw new Error("Visuals are not ready yet.");
  await presenter(chatId, html, title);
}
