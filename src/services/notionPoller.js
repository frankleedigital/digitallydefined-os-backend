// src/services/notionPoller.js
// Automated Notion Product & Idea Poller for Antigravity Notion Architect
// Polls Notion databases using NOTION_API_KEY, detects newly added rows,
// and triggers the product manufacturing / content pipeline.

import fetch from 'node-fetch';

const NOTION_API_KEY = process.env.NOTION_API_KEY;
const IDEAS_DB_ID = process.env.NOTION_IDEAS_DB_ID;
const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_SERVICE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_ANON_KEY;

export async function pollNotionNewProducts() {
  if (!NOTION_API_KEY || !IDEAS_DB_ID) {
    console.log('[NotionPoller] NOTION_API_KEY or NOTION_IDEAS_DB_ID not set. Skipping poll.');
    return { success: false, reason: 'Missing Notion credentials' };
  }

  console.log('[NotionPoller] Polling Notion Ideas/Products database for new entries...');

  try {
    // Query Notion database for recently created items
    const notionRes = await fetch(`https://api.notion.com/v1/databases/${IDEAS_DB_ID}/query`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${NOTION_API_KEY}`,
        'Notion-Version': '2022-06-28',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        page_size: 10,
        sorts: [{ timestamp: 'created_time', direction: 'descending' }],
      }),
    });

    if (!notionRes.ok) {
      const errText = await notionRes.text();
      console.error(`[NotionPoller] Notion API error: ${notionRes.status} ${errText}`);
      return { success: false, error: errText };
    }

    const data = await notionRes.json();
    const results = data.results || [];
    console.log(`[NotionPoller] Retrieved ${results.length} pages from Notion database.`);

    let processedCount = 0;

    for (const page of results) {
      const pageId = page.id;
      const createdTime = page.created_time;
      
      // Extract title property
      const props = page.properties || {};
      let title = 'Untitled Product';
      
      for (const [key, val] of Object.entries(props)) {
        if (val.type === 'title' && val.title && val.title.length > 0) {
          title = val.title.map(t => t.plain_text).join('');
          break;
        }
      }

      // Check if already processed in Supabase
      if (SUPABASE_URL && SUPABASE_SERVICE_KEY) {
        const checkRes = await fetch(`${SUPABASE_URL}/rest/v1/opportunity_ledger?select=id&title=eq.${encodeURIComponent(title)}`, {
          headers: {
            apikey: SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
          },
        });
        const existing = await checkRes.json();

        if (existing && existing.length > 0) {
          // Already tracked
          continue;
        }

        // New product detected! Insert into opportunity_ledger and trigger factory
        console.log(`[NotionPoller] 🚀 New Notion product idea detected: "${title}" (${pageId})`);

        await fetch(`${SUPABASE_URL}/rest/v1/opportunity_ledger`, {
          method: 'POST',
          headers: {
            apikey: SUPABASE_SERVICE_KEY,
            Authorization: `Bearer ${SUPABASE_SERVICE_KEY}`,
            'Content-Type': 'application/json',
            Prefer: 'return=minimal',
          },
          body: JSON.stringify({
            title: title,
            description: `Imported via Notion Architect Poller from page ${pageId}`,
            score: 95.0,
            status: 'detected',
            metadata: { notion_page_id: pageId, created_time: createdTime },
          }),
        });

        processedCount++;
      }
    }

    return { success: true, newProductsDetected: processedCount };
  } catch (err) {
    console.error('[NotionPoller] Exception during poll:', err);
    return { success: false, error: err.message };
  }
}
