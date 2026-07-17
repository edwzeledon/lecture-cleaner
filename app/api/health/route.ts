import { NextResponse } from 'next/server';
import { getDatabase } from '@/lib/db';
import { checkFFmpegInstalled } from '@/lib/ffmpeg';
import { checkPopplerInstalled } from '@/lib/slides/pdf';
import { checkEdgeTtsInstalled } from '@/lib/tts/edgeTts';
import { isAnthropicConfigured } from '@/lib/anthropic';

export async function GET() {
  const services = {
    database: false,
    ffmpeg: false,
    poppler: false,
    edgeTts: false,
    anthropic: isAnthropicConfigured(),
  };
  try {
    getDatabase();
    services.database = true;
  } catch { /* leave false */ }
  try { services.ffmpeg = await checkFFmpegInstalled(); } catch { /* leave false */ }
  try { services.poppler = await checkPopplerInstalled(); } catch { /* leave false */ }
  try { services.edgeTts = await checkEdgeTtsInstalled(); } catch { /* leave false */ }

  const critical = services.database && services.ffmpeg && services.poppler && services.edgeTts;
  const status = !critical ? 'unhealthy' : services.anthropic ? 'healthy' : 'degraded';
  return NextResponse.json({ status, services }, { status: status === 'unhealthy' ? 503 : 200 });
}
