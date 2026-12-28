import { NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';

const TERMINAL_STATUSES = new Set(['success', 'error', 'conflict']);

export async function GET() {
  try {
    const statusFile = path.join(process.cwd(), 'data', 'update-status.json');
    if (fs.existsSync(statusFile)) {
      const content = fs.readFileSync(statusFile, 'utf8');
      const data = JSON.parse(content);
      // Treat terminal states older than 2 minutes as idle
      if (TERMINAL_STATUSES.has(data.status) && data.timestamp && (Date.now() - data.timestamp > 120000)) {
        return NextResponse.json({ status: 'idle' });
      }
      return NextResponse.json(data);
    }
    return NextResponse.json({ status: 'idle' });
  } catch (error) {
    return NextResponse.json({ status: 'error', error: error.message }, { status: 500 });
  }
}

export async function POST() {
  try {
    const webhookUrl = process.env.WEBHOOK_UPDATE_URL || 'http://100.70.118.53:9099/webhook-update_9router';
    const webhookToken = process.env.WEBHOOK_UPDATE_TOKEN;

    if (!webhookToken) {
      return NextResponse.json(
        { success: false, message: 'WEBHOOK_UPDATE_TOKEN is not configured in environment.' },
        { status: 500 }
      );
    }

    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${webhookToken}`,
      },
      signal: AbortSignal.timeout(15000),
    });

    const payload = await res.json().catch(() => ({}));
    if (res.ok) {
      return NextResponse.json({
        success: true,
        message: payload.message || 'Update triggered in background',
      });
    }

    return NextResponse.json(
      {
        success: false,
        message: payload.message || payload.error || `Webhook failed (HTTP ${res.status})`,
      },
      { status: res.status >= 400 && res.status < 600 ? res.status : 500 }
    );
  } catch (error) {
    return NextResponse.json({ success: false, message: error.message, error: error.message }, { status: 500 });
  }
}
