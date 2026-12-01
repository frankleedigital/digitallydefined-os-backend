// Add Notion Poller endpoint to api/index.js or create api/cron-notion-poller.js
export default async function handler(req, res) {
  if (req.method !== 'POST' && req.method !== 'GET') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { pollNotionNewProducts } = await import('../src/services/notionPoller.js');
    const result = await pollNotionNewProducts();
    return res.status(200).json({ success: true, result });
  } catch (err) {
    console.error('[Notion Poller Route Error]', err);
    return res.status(500).json({ success: false, error: err.message });
  }
}
