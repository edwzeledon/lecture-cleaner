// app/api/health/route.ts
// System health check endpoint

import { NextRequest, NextResponse } from 'next/server';
import { databaseExists } from '@/lib/db';
import { isGeminiConfigured, createGeminiClient } from '@/lib/gemini';
import { checkFFmpegInstalled } from '@/lib/ffmpeg';
import { isWhisperAvailable } from '@/lib/processing';

// Local response shape (removed from shared types in the v3 pivot; this route is
// rewritten in Task 10).
interface HealthResponse {
  status: 'healthy' | 'degraded' | 'unhealthy';
  services: {
    database: boolean;
    ffmpeg: boolean;
    whisperx: boolean;
    gemini: boolean;
  };
  version: string;
}

/**
 * GET /api/health - System health check
 */
export async function GET(request: NextRequest) {
  try {
    const services = {
      database: false,
      ffmpeg: false,
      whisperx: false,
      gemini: false,
    };

    // Check database
    try {
      services.database = databaseExists();
    } catch {
      services.database = false;
    }

    // Check FFmpeg
    try {
      services.ffmpeg = await checkFFmpegInstalled();
    } catch {
      services.ffmpeg = false;
    }

    // Check WhisperX/Whisper
    try {
      services.whisperx = await isWhisperAvailable();
    } catch {
      services.whisperx = false;
    }

    // Check Gemini
    if (isGeminiConfigured()) {
      try {
        const client = createGeminiClient();
        if (client) {
          services.gemini = await client.healthCheck();
        }
      } catch {
        services.gemini = false;
      }
    }

    // Determine overall status
    let status: HealthResponse['status'] = 'healthy';

    // Critical services
    if (!services.database || !services.ffmpeg) {
      status = 'unhealthy';
    }
    // Optional but important services
    else if (!services.whisperx || !services.gemini) {
      status = 'degraded';
    }

    const response: HealthResponse = {
      status,
      services,
      version: '2.0.0',
    };

    const httpStatus = status === 'unhealthy' ? 503 : 200;
    return NextResponse.json(response, { status: httpStatus });
  } catch (error: any) {
    return NextResponse.json(
      {
        status: 'unhealthy',
        services: {
          database: false,
          ffmpeg: false,
          whisperx: false,
          gemini: false,
        },
        version: '2.0.0',
        error: error.message,
      },
      { status: 503 }
    );
  }
}
