import express from 'express';
import cors from 'cors';

const app = express();
const PORT = process.env.PORT || 3000;

// ── CONFIG ─────────────────────────────────────────────────
const CONFIG = {
  ringy: {
    url: 'https://app.ringy.com/api/public/leads/new-lead',
    sid: process.env.RINGY_SID || '',
    authToken: process.env.RINGY_AUTH_TOKEN || '',
  },
  close: {
    url: 'https://api.close.com/api/v1/lead/',
    apiKey: process.env.CLOSE_API_KEY || '',
  },
  inboundSecret: process.env.INBOUND_SECRET || 'meridian-secret-2026',
};

app.use(cors());
app.use(express.json());

// ── HEALTH CHECK ───────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ status: 'Meridian Relay — online', timestamp: new Date().toISOString() });
});

// ── MAIN RELAY ENDPOINT ────────────────────────────────────
app.post('/relay', async (req, res) => {

  const secret = req.headers['x-meridian-secret'];
  if (secret !== CONFIG.inboundSecret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const lead = req.body;
  if (!lead || !lead.lead_id) {
    return res.status(400).json({ error: 'Invalid payload — missing lead_id' });
  }

  console.log(`[${new Date().toISOString()}] Lead ${lead.lead_id} — ${lead.first_name} ${lead.last_name} — ${lead.state} — ${lead.product_type}`);

  const [ringyResult, closeResult] = await Promise.allSettled([
    postToRingy(lead),
    postToClose(lead),
  ]);

  const response = {
    lead_id: lead.lead_id,
    timestamp: new Date().toISOString(),
    ringy: ringyResult.status === 'fulfilled' ? ringyResult.value : { error: ringyResult.reason?.message },
    close: closeResult.status === 'fulfilled' ? closeResult.value : { error: closeResult.reason?.message },
  };

  console.log(`[${lead.lead_id}] Result:`, JSON.stringify(response));
  res.json(response);
});

// ── RINGY POST ─────────────────────────────────────────────
// Ringy public API — SID + Auth Token authentication
async function postToRingy(lead) {
  if (!CONFIG.ringy.sid || !CONFIG.ringy.authToken) {
    return { skipped: 'RINGY_SID or RINGY_AUTH_TOKEN not set' };
  }

  // Ringy expects phone as digits only
  const phoneDigits = lead.phone.replace(/\D/g, '');

  const payload = {
    // Auth
    sid: CONFIG.ringy.sid,
    auth_token: CONFIG.ringy.authToken,
    // Contact fields
    first_name: lead.first_name,
    last_name: lead.last_name,
    phone: phoneDigits,
    email: lead.email,
    // Additional fields Ringy accepts
    state: lead.state,
    zip_code: lead.zip,
    // Notes — full lead detail
    notes: buildNotes(lead),
    // Tags for filtering in Ringy
    tags: buildTags(lead),
  };

  const res = await fetch(CONFIG.ringy.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });

  const text = await res.text();
  if (!res.ok) throw new Error(`Ringy ${res.status}: ${text}`);

  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { success: true, status: res.status, data };
}

// ── CLOSE.COM POST ─────────────────────────────────────────
async function postToClose(lead) {
  if (!CONFIG.close.apiKey) return { skipped: 'CLOSE_API_KEY not set' };

  const payload = {
    name: `${lead.first_name} ${lead.last_name}`,
    status_label: 'New Lead',
    description: buildNotes(lead),
    contacts: [{
      name: `${lead.first_name} ${lead.last_name}`,
      phones: [{ phone: lead.phone.replace(/\D/g, ''), type: 'mobile' }],
      emails: [{ email: lead.email, type: 'office' }],
    }],
    custom: {
      'Lead ID': lead.lead_id,
      'Product Type': productLabel(lead.product_type),
      'State': lead.state,
      'ZIP': lead.zip,
      'Date of Birth': lead.dob,
      'Gender': lead.gender,
      'Income Range': lead.income_range,
      'Tobacco': lead.tobacco,
      'Health Rating': lead.health_rating || '',
      'Best Time to Contact': lead.best_time_to_contact || '',
      'Source': 'Meridian Lead Platform',
      'Received': lead.timestamp,
      // MP fields
      ...(lead.mortgage_balance    && { 'Mortgage Balance':    lead.mortgage_balance }),
      ...(lead.coverage_amount     && { 'Coverage Amount':     lead.coverage_amount }),
      ...(lead.term_length         && { 'Term Length':         lead.term_length + ' years' }),
      ...(lead.beneficiary         && { 'Beneficiary':         lead.beneficiary }),
      ...(lead.existing_life       && { 'Existing Life Ins':   lead.existing_life }),
      // TCPA
      'TCPA Consent': lead.tcpa_consent ? 'Yes' : 'No',
      'TCPA Language': lead.tcpa_language,
    },
  };

  const res = await fetch(CONFIG.close.url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Basic ${Buffer.from(CONFIG.close.apiKey + ':').toString('base64')}`,
    },
    body: JSON.stringify(payload),
  });

  if (!res.ok) throw new Error(`Close ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return { success: true, close_lead_id: data.id };
}

// ── HELPERS ────────────────────────────────────────────────
function productLabel(type) {
  return { mp: 'Mortgage Protection', vet: 'Veterans Life', final_expense: 'Final Expense' }[type] || type;
}

function buildTags(lead) {
  const tags = ['meridian', lead.state, productLabel(lead.product_type)];
  if (lead.tobacco === 'yes') tags.push('tobacco');
  if (lead.health_rating) tags.push(lead.health_rating + '-health');
  return tags;
}

function buildNotes(lead) {
  const lines = [
    `MERIDIAN LEAD — ${lead.lead_id}`,
    `Product: ${productLabel(lead.product_type)}`,
    `Received: ${lead.timestamp}`,
    `Source: ${lead.source}`,
    ``,
  ];

  if (lead.product_type === 'mp') {
    lines.push(
      `── MORTGAGE PROTECTION ──`,
      `Mortgage Balance: ${lead.mortgage_balance}`,
      `Coverage Amount: ${lead.coverage_amount}`,
      `Term Length: ${lead.term_length} years`,
      `Beneficiary: ${lead.beneficiary}`,
      `Existing Life Insurance: ${lead.existing_life}`,
    );
  } else {
    lines.push(
      `── ${productLabel(lead.product_type).toUpperCase()} ──`,
      `Coverage Amount: ${lead.coverage_amount}`,
      `Current Coverage: ${lead.current_coverage}`,
    );
  }

  lines.push(
    ``,
    `── HEALTH ──`,
    `Health Rating: ${lead.health_rating || 'N/A'}`,
    `Tobacco: ${lead.tobacco}`,
    `Best Time to Contact: ${lead.best_time_to_contact || 'Anytime'}`,
    ``,
    `── PERSONAL ──`,
    `DOB: ${lead.dob}`,
    `Gender: ${lead.gender}`,
    `State: ${lead.state} | ZIP: ${lead.zip}`,
    `Income: ${lead.income_range}`,
    ``,
    `── COMPLIANCE ──`,
    `TCPA Consent: ${lead.tcpa_consent ? 'YES' : 'NO'}`,
    `TCPA Language: ${lead.tcpa_language}`,
  );

  return lines.join('\n');
}

app.listen(PORT, () => {
  console.log(`Meridian Relay running on port ${PORT}`);
});
