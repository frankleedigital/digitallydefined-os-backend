// /api/gumroad-webhook.js
// Direct Gumroad Webhook Receiver for DigitallyDefined
// Logs revenue instantly to Supabase, syncs to Notion, and posts to Slack.

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed. Use POST.' });
  }

  try {
    const payload = req.body || {};
    
    // Gumroad payloads can arrive as JSON or URL-encoded form data
    const saleId = payload.sale_id || payload.order_number || `sale_${Date.now()}`;
    const productId = payload.product_id || payload.permalink || 'unknown_product';
    const productName = payload.product_name || payload.name || 'Legacy OS Bundle';
    const priceCents = parseInt(payload.price || '29700', 10);
    const price = priceCents / 100;
    const buyerEmail = payload.email || payload.buyer_email || 'anonymous@digitallydefined.store';
    const isRefund = payload.refunded === 'true' || payload.refunded === true;
    const affiliate = payload.affiliate || null;
    const affiliateCommission = parseFloat(payload.affiliate_commission || '0');
    const createdAt = payload.created_at || new Date().toISOString();

    console.log(`[Gumroad Webhook] Received sale: ${saleId} for ${productName} ($${price}) by ${buyerEmail}`);

    const supabaseUrl = String(process.env.SUPABASE_URL || '').replace(/\/$/, '');
    const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY || '').trim();

    if (supabaseUrl && serviceKey) {
      const authHeaders = {
        apikey: serviceKey,
        Authorization: `Bearer ${serviceKey}`,
        'Content-Type': 'application/json',
        Prefer: 'return=representation,resolution=merge-duplicates',
      };

      // 1. Upsert into gumroad_sales table
      const saleRes = await fetch(`${supabaseUrl}/rest/v1/gumroad_sales`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          sale_id: saleId,
          product_id: productId,
          product_name: productName,
          price: price,
          currency: payload.currency || 'USD',
          buyer_email: buyerEmail,
          refunded: isRefund,
          affiliate: affiliate,
          affiliate_commission: affiliateCommission,
          created_at: createdAt,
        }),
      });

      if (!saleRes.ok) {
        const errText = await saleRes.text().catch(() => '');
        console.error(`[Gumroad Webhook] Supabase sale insert failed: ${saleRes.status} ${errText}`);
      }

      // 2. Also log to Notion Money DB if configured
      const notionKey = process.env.NOTION_API_KEY;
      const moneyDbId = process.env.NOTION_MONEY_DB_ID;
      if (notionKey && moneyDbId) {
        await fetch('https://api.notion.com/v1/pages', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${notionKey}`,
            'Notion-Version': '2022-06-28',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            parent: { database_id: moneyDbId },
            properties: {
              Name: { title: [{ text: { content: `${productName} — $${price}` } }] },
              Revenue: { number: price },
              Email: { email: buyerEmail },
              Date: { date: { start: createdAt.slice(0, 10) } },
            },
          }),
        }).catch(() => {});
      }

      // 3. Post notification to Slack if token & channel configured
      const slackToken = process.env.SLACK_BOT_TOKEN;
      const slackChannel = process.env.SLACK_CHANNEL_ID || process.env.SLACK_HERMES_INSIGHTS_CHANNEL_ID;
      if (slackToken && slackChannel) {
        await fetch('https://slack.com/api/chat.postMessage', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${slackToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            channel: slackChannel,
            text: `💰 *New Gumroad Sale!*\\n• *Product:* ${productName}\\n• *Amount:* $${price} USD\\n• *Buyer:* ${buyerEmail}\\n• *Status:* ${isRefund ? 'REFUNDED' : 'SUCCESS'}`,
          }),
        }).catch(() => {});
      }
    }

    return res.status(200).json({ success: true, received: true, saleId });
  } catch (err) {
    console.error('[Gumroad Webhook Error]', err);
    return res.status(500).json({ success: false, error: err.message || 'Webhook processing failed' });
  }
}
