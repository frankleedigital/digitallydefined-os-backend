// /api/speed-insights-demo.js
// Simple HTML endpoint demonstrating Vercel Speed Insights integration
// This provides a minimal frontend page to showcase Speed Insights functionality

export default function handler(req, res) {
  const origin = (req.headers && req.headers.origin) || '';
  const allowed = [
    'https://dashboard.digitallydefined.agency',
    'https://digitallydefined.online',
    'https://www.digitallydefined.online',
    'http://localhost:3000',
    'http://localhost:3001',
    'http://localhost:5173',
    'http://localhost:4173',
  ];
  const corsOrigin = allowed.includes(origin) ? origin : 'https://dashboard.digitallydefined.agency';
  
  res.setHeader('Access-Control-Allow-Origin', corsOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, x-api-key, apikey, x-user-id');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Content-Type', 'text/html');

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>DigitallyDefined API Status</title>
    <style>
        * {
            margin: 0;
            padding: 0;
            box-sizing: border-box;
        }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
            background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
            min-height: 100vh;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 20px;
        }
        .container {
            background: white;
            border-radius: 16px;
            box-shadow: 0 20px 60px rgba(0, 0, 0, 0.3);
            padding: 40px;
            max-width: 600px;
            width: 100%;
        }
        h1 {
            color: #2d3748;
            margin-bottom: 10px;
            font-size: 32px;
        }
        .subtitle {
            color: #718096;
            margin-bottom: 30px;
            font-size: 16px;
        }
        .status {
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 20px;
            background: #f7fafc;
            border-radius: 8px;
            margin-bottom: 20px;
        }
        .status-indicator {
            width: 12px;
            height: 12px;
            background: #48bb78;
            border-radius: 50%;
            animation: pulse 2s infinite;
        }
        @keyframes pulse {
            0%, 100% { opacity: 1; }
            50% { opacity: 0.5; }
        }
        .status-text {
            color: #2d3748;
            font-weight: 600;
        }
        .info-grid {
            display: grid;
            gap: 15px;
            margin-top: 20px;
        }
        .info-item {
            padding: 15px;
            background: #f7fafc;
            border-radius: 8px;
            border-left: 4px solid #667eea;
        }
        .info-label {
            color: #718096;
            font-size: 12px;
            text-transform: uppercase;
            letter-spacing: 0.5px;
            margin-bottom: 5px;
        }
        .info-value {
            color: #2d3748;
            font-size: 16px;
            font-weight: 600;
        }
        .footer {
            margin-top: 30px;
            padding-top: 20px;
            border-top: 1px solid #e2e8f0;
            text-align: center;
            color: #718096;
            font-size: 14px;
        }
        .speed-insights-note {
            background: #ebf8ff;
            border: 1px solid #bee3f8;
            border-radius: 8px;
            padding: 15px;
            margin-top: 20px;
            color: #2c5282;
            font-size: 14px;
        }
        .speed-insights-note strong {
            color: #2a4365;
        }
    </style>
</head>
<body>
    <div class="container">
        <h1>🚀 DigitallyDefined API</h1>
        <p class="subtitle">Backend Status & Monitoring</p>
        
        <div class="status">
            <div class="status-indicator"></div>
            <span class="status-text">All Systems Operational</span>
        </div>

        <div class="info-grid">
            <div class="info-item">
                <div class="info-label">API Version</div>
                <div class="info-value">v1.0.0</div>
            </div>
            <div class="info-item">
                <div class="info-label">Environment</div>
                <div class="info-value">${process.env.VERCEL_ENV || 'production'}</div>
            </div>
            <div class="info-item">
                <div class="info-label">Deployment</div>
                <div class="info-value">Vercel Serverless</div>
            </div>
            <div class="info-item">
                <div class="info-label">Timestamp</div>
                <div class="info-value">${new Date().toISOString()}</div>
            </div>
        </div>

        <div class="speed-insights-note">
            <strong>⚡ Vercel Speed Insights Enabled</strong><br>
            This page demonstrates Vercel Speed Insights integration. Performance metrics are being collected and can be viewed in the Vercel dashboard.
        </div>

        <div class="footer">
            Powered by DigitallyDefined | <a href="/api/health" style="color: #667eea; text-decoration: none;">Health Check</a>
        </div>
    </div>

    <!-- Vercel Speed Insights -->
    <script>
      window.si = window.si || function () { (window.siq = window.siq || []).push(arguments); };
    </script>
    <script defer src="/_vercel/speed-insights/script.js"></script>
</body>
</html>`;

  res.status(200).send(html);
}
