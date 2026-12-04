/**
 * Text → PNG raster for Unlimited-SVG (white board with title + bullets).
 */
import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { LlmService } from './llmService';

const SCRIPT = `
import sys, textwrap
from PIL import Image, ImageDraw, ImageFont

out, title, body = sys.argv[1], sys.argv[2], sys.argv[3]
W, H = 1280, 1280
img = Image.new("RGB", (W, H), (252, 252, 250))
d = ImageDraw.Draw(img)
try:
    font_t = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Unicode.ttf", 54)
    font_b = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial Unicode.ttf", 32)
except Exception:
    try:
        font_t = ImageFont.truetype("/usr/share/fonts/dejavu/DejaVuSans-Bold.ttf", 54)
        font_b = ImageFont.truetype("/usr/share/fonts/dejavu/DejaVuSans.ttf", 32)
    except Exception:
        font_t = font_b = ImageFont.load_default()

d.rounded_rectangle([64, 64, W-64, H-64], radius=28, outline=(30, 40, 60), width=4, fill=(255,255,255))
y = 120
for line in textwrap.wrap(title or "Untitled", width=22)[:3]:
    d.text((110, y), line, fill=(20, 40, 80), font=font_t)
    y += 70
y += 20
d.line([110, y, W-110, y], fill=(200, 210, 220), width=2)
y += 36
for raw in body.replace("\\r", "").split("\\n"):
    line = raw.strip()
    if not line:
        y += 18
        continue
    bullet = line if line.startswith(("•", "-", "*", "·")) else ("• " + line)
    for wrap in textwrap.wrap(bullet, width=36)[:4]:
        if y > H - 140:
            break
        d.text((120, y), wrap, fill=(40, 50, 70), font=font_b)
        y += 48
    if y > H - 140:
        break
img.save(out, "PNG")
print(out)
`;

export async function rasterizeTextPrompt(
  prompt: string,
  outPath: string,
  opts?: { llm?: LlmService; userId?: string },
): Promise<{ title: string; body: string; path: string }> {
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  const structured = await structurePrompt(prompt, opts?.llm, opts?.userId);
  await runPillow(outPath, structured.title, structured.body);
  if (!fs.existsSync(outPath)) {
    throw new Error('文字栅格化失败：未生成 PNG');
  }
  return { ...structured, path: outPath };
}

async function structurePrompt(
  prompt: string,
  llm?: LlmService,
  userId?: string,
): Promise<{ title: string; body: string }> {
  const cleaned = String(prompt || '').trim();
  if (!cleaned) {
    return { title: '空白', body: '' };
  }
  if (!llm) {
    return splitHeuristic(cleaned);
  }
  try {
    const raw = await llm.chat(
      [
        {
          role: 'system',
          content:
            '把用户描述整理成适合画信息图的短标题和条目。只输出 JSON：{"title":"...","bullets":["..."]}。标题≤20字，条目≤8条，每条≤40字。不要 markdown。',
        },
        { role: 'user', content: cleaned.slice(0, 4000) },
      ],
      { userId, temperature: 0.3, maxTokens: 800, reasoningEffort: 'none' },
    );
    const m = raw.match(/\{[\s\S]*\}/);
    if (m) {
      const j = JSON.parse(m[0]);
      const title = String(j.title || '示意图').slice(0, 40);
      const bullets = Array.isArray(j.bullets) ? j.bullets.map((x: any) => String(x)).filter(Boolean).slice(0, 8) : [];
      return { title, body: bullets.map((b: string) => `• ${b}`).join('\n') };
    }
  } catch {
    /* fall through */
  }
  return splitHeuristic(cleaned);
}

function splitHeuristic(text: string): { title: string; body: string } {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 1) {
    const t = text.slice(0, 40);
    const rest = text.length > 40 ? text.slice(40) : '';
    return { title: t || '示意图', body: rest };
  }
  return { title: lines[0].slice(0, 40), body: lines.slice(1).map((l) => (l.startsWith('•') ? l : `• ${l}`)).join('\n') };
}

function runPillow(outPath: string, title: string, body: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('python3', ['-c', SCRIPT, outPath, title, body], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`Pillow 栅格化失败: ${(stderr || `exit ${code}`).slice(0, 400)}`));
    });
    child.on('error', (err) => reject(err));
  });
}
