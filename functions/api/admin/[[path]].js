const COOKIE = '__Host-mm_crm';
const SESSION_SECONDS = 8 * 60 * 60;
const encoder = new TextEncoder();
const stages = ['new', 'conversation', 'follow_up', 'waiting_for_slot', 'scheduled', 'completed', 'lost'];
const appointmentStages = ['scheduled', 'completed'];
const appointmentStagesSql = "('" + appointmentStages.join("', '") + "')";
const visibleAppointment = "CASE WHEN stage IN " + appointmentStagesSql + " THEN appointment_at ELSE '' END";
const isClient = 'EXISTS (SELECT 1 FROM lead_history WHERE lead_id = leads.id AND stage IN ' + appointmentStagesSql + ')';
const qualifications = ['unrated', 'cold', 'warm', 'hot'];
const sources = ['unknown', 'website', 'whatsapp', 'instagram', 'google', 'referral', 'other'];
const campaignFields = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'utm_term'];
const leadFields = [
  'name', 'phone', 'email', 'service_id', 'stage', 'qualification', 'source',
  'next_action', 'follow_up_on', 'appointment_at', 'notes', ...campaignFields, 'first_contact_at',
];
const serviceFields = ['name', 'description', 'duration_minutes', 'price_cents', 'active'];

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(data, status = 200, extraHeaders = {}) {
  return Response.json(data, {
    status,
    headers: {
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex',
      ...extraHeaders,
    },
  });
}

function sessionCookie(value, maxAge) {
  return COOKIE + '=' + value + '; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=' + maxAge;
}

async function sign(key, value) {
  const signature = new Uint8Array(await crypto.subtle.sign('HMAC', key, encoder.encode(value)));
  return Array.from(signature, byte => byte.toString(16).padStart(2, '0')).join('');
}

function secureEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index++) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

async function readJson(request) {
  if (request.headers.get('origin') !== new URL(request.url).origin) {
    throw new RequestError(403, 'Origem do pedido inválida.');
  }
  if (request.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
    throw new RequestError(415, 'Utilize o formato JSON.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new RequestError(400, 'Pedido inválido.');
  let body = '';
  let size = 0;
  const decoder = new TextDecoder();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 16384) {
      await reader.cancel();
      throw new RequestError(413, 'O pedido excede o tamanho permitido.');
    }
    body += decoder.decode(value, { stream: true });
  }
  try {
    const data = JSON.parse(body + decoder.decode());
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch {
    // Return the same error for malformed JSON and unsupported payload types.
  }
  throw new RequestError(400, 'Pedido inválido.');
}

function textField(data, field, max, label, required = false) {
  const value = data[field] ?? '';
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) {
    throw new RequestError(400, 'Verifique o campo ' + label + '.');
  }
  return value.trim();
}

function choice(data, field, choices, label) {
  if (!choices.includes(data[field])) {
    throw new RequestError(400, 'Selecione uma opção válida para ' + label + '.');
  }
  return data[field];
}

function integer(value, min, max, label, optional = true) {
  if (optional && (value === null || value === undefined)) return null;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RequestError(400, 'Verifique o campo ' + label + '.');
  }
  return value;
}

function dateField(data, field, label, withTime = false) {
  const value = textField(data, field, withTime ? 16 : 10, label);
  if (!value) return '';
  const pattern = withTime ? /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/ : /^\d{4}-\d{2}-\d{2}$/;
  const date = new Date(value + (withTime ? ':00Z' : 'T00:00:00Z'));
  if (!pattern.test(value) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, value.length) !== value) {
    throw new RequestError(400, 'Verifique o campo ' + label + '.');
  }
  return value;
}

async function leadValues(data, db) {
  const stage = choice(data, 'stage', stages, 'etapa');
  const email = textField(data, 'email', 254, 'e-mail');
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new RequestError(400, 'Introduza um e-mail válido.');
  }
  const serviceId = integer(data.service_id, 1, Number.MAX_SAFE_INTEGER, 'serviço');
  if (serviceId !== null && !await db.prepare('SELECT id FROM services WHERE id = ?').bind(serviceId).first()) {
    throw new RequestError(400, 'Selecione um serviço existente.');
  }
  return [
    textField(data, 'name', 120, 'nome', true),
    textField(data, 'phone', 40, 'telefone'),
    email,
    serviceId,
    stage,
    choice(data, 'qualification', qualifications, 'qualificação'),
    choice(data, 'source', sources, 'origem'),
    textField(data, 'next_action', 240, 'próxima ação'),
    dateField(data, 'follow_up_on', 'data de seguimento'),
    appointmentStages.includes(stage) ? dateField(data, 'appointment_at', 'data do agendamento', true) : '',
    textField(data, 'notes', 2000, 'notas'),
    ...campaignFields.map(field => textField(data, field, 200, field)),
    dateField(data, 'first_contact_at', 'data do primeiro contacto', true),
  ];
}

function serviceValues(data) {
  if (typeof data.active !== 'boolean') throw new RequestError(400, 'Verifique o estado do serviço.');
  return [
    textField(data, 'name', 120, 'nome', true),
    textField(data, 'description', 600, 'descrição'),
    integer(data.duration_minutes, 1, 1440, 'duração'),
    integer(data.price_cents, 0, 10000000, 'preço'),
    Number(data.active),
  ];
}

async function login(request, env, key, now) {
  const data = await readJson(request);
  const password = data.password;
  if (typeof password !== 'string' || !password.length || password.length > 512) {
    throw new RequestError(400, 'Introduza a palavra-passe.');
  }
  const db = env.CRM_DB;
  const clientKey = await sign(key, 'client:' + (request.headers.get('CF-Connecting-IP') ?? 'local'));
  const expires = now + 900;
  const [, attempt] = await db.batch([
    db.prepare('DELETE FROM login_attempts WHERE expires_at <= ?').bind(now),
    db.prepare(
      'INSERT INTO login_attempts (client_key, expires_at, attempts) VALUES (?, ?, 1) ' +
      'ON CONFLICT(client_key) DO UPDATE SET attempts = min(attempts + 1, 9) RETURNING attempts',
    ).bind(clientKey, expires),
  ]);
  if (attempt.results[0].attempts > 8) {
    return json({ error: 'Demasiadas tentativas. Volte a tentar dentro de alguns minutos.' }, 429);
  }
  const [supplied, expected] = await Promise.all([
    sign(key, 'password:' + password),
    sign(key, 'password:' + env.CRM_ADMIN_PASSWORD),
  ]);
  if (!secureEqual(supplied, expected)) return json({ error: 'Palavra-passe incorreta.' }, 401);

  const token = crypto.randomUUID() + crypto.randomUUID();
  const sessionKey = await sign(key, 'session:' + token);
  await db.batch([
    db.prepare('DELETE FROM login_attempts WHERE client_key = ?').bind(clientKey),
    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').bind(now),
    db.prepare('INSERT INTO admin_sessions (session_key, expires_at) VALUES (?, ?)').bind(sessionKey, now + SESSION_SECONDS),
  ]);
  return json({ authenticated: true }, 200, { 'Set-Cookie': sessionCookie(token, SESSION_SECONDS) });
}

async function activeSession(request, db, key, now) {
  const cookie = request.headers.get('cookie')?.split(';').map(value => value.trim())
    .find(value => value.startsWith(COOKIE + '='));
  const token = cookie?.slice(COOKIE.length + 1) ?? '';
  if (!/^[a-f0-9-]{72}$/.test(token)) return null;
  const sessionKey = await sign(key, 'session:' + token);
  return await db.prepare('SELECT session_key FROM admin_sessions WHERE session_key = ? AND expires_at > ?')
    .bind(sessionKey, now).first('session_key');
}

function dateRange(query, prefix, column, label, parameters) {
  const dates = { from: query.get(prefix + '_from'), to: query.get(prefix + '_to') };
  const from = dateField(dates, 'from', label + ' (início)');
  const to = dateField(dates, 'to', label + ' (fim)');
  if (from && to && from > to) {
    throw new RequestError(400, 'A data inicial deve ser anterior ou igual à data final no intervalo de ' + label + '.');
  }
  if (!from && !to) return '';

  const conditions = [column + " <> ''"];
  if (from) {
    conditions.push(column + ' >= ?');
    parameters.push(from + 'T00:00');
  }
  if (to) {
    conditions.push(column + ' <= ?');
    parameters.push(to + 'T23:59');
  }
  return conditions.join(' AND ');
}

function matchAny(column, values, filters, parameters) {
  if (!values.length) return;
  filters.push(column + ' IN (SELECT value FROM json_each(?))');
  parameters.push(JSON.stringify([...new Set(values)]));
}

function contactSearch(query, filters, parameters) {
  const term = (query.get('q') ?? '').trim().slice(0, 120);
  if (term) {
    filters.push('(instr(lower(leads.name), lower(?)) OR instr(leads.phone, ?) OR instr(lower(leads.email), lower(?)))');
    parameters.push(term, term, term);
  }
  const selectedSources = query.getAll('source').filter(Boolean);
  if (selectedSources.some(source => !sources.includes(source))) {
    throw new RequestError(400, 'Selecione uma origem válida.');
  }
  matchAny('leads.source', selectedSources, filters, parameters);
  const firstContact = dateRange(query, 'contact', 'leads.first_contact_at', 'primeiro contacto', parameters);
  if (firstContact) filters.push(firstContact);
}

function pageNumber(query) {
  return Math.min(100000, Math.max(1, Number.parseInt(query.get('page'), 10) || 1));
}

async function listClients(db, query) {
  const filters = [isClient];
  const parameters = [];
  contactSearch(query, filters, parameters);
  const appointment = dateRange(query, 'appointment', 'client_appointments.appointment_at', 'agendamento', parameters);
  if (appointment) {
    filters.push("EXISTS (SELECT 1 FROM client_appointments WHERE lead_id = leads.id AND status IN ('scheduled', 'completed') AND " + appointment + ')');
  }
  const where = ' WHERE ' + filters.join(' AND ');
  const pageSize = 40;
  const [clients, count] = await db.batch([
    db.prepare('SELECT id, name, phone, email, stage, service_name, ' + visibleAppointment +
      ' AS appointment_at FROM leads' + where +
      ' ORDER BY NULLIF(' + visibleAppointment + ", '') ASC NULLS LAST, name COLLATE NOCASE, id LIMIT ? OFFSET ?")
      .bind(...parameters, pageSize, (pageNumber(query) - 1) * pageSize),
    db.prepare('SELECT count(*) AS total FROM leads' + where).bind(...parameters),
  ]);
  return json({ clients: clients.results, total: count.results[0].total, page_size: pageSize });
}

function sessionHistoryCtes(where) {
  return `
      WITH matching_leads AS (
        SELECT id, stage, service_name, service_price_cents, appointment_at,
          EXISTS (SELECT 1 FROM lead_history WHERE lead_id = leads.id AND stage = 'completed') AS was_completed
        FROM leads${where}
      ),
      completed_sessions AS (
        SELECT appointment.lead_id, appointment.appointment_at, appointment.service_price_cents,
          row_number() OVER (PARTITION BY appointment.lead_id ORDER BY appointment.appointment_at, appointment.id) AS position
        FROM matching_leads
        JOIN client_appointments AS appointment ON appointment.lead_id = matching_leads.id
        WHERE appointment.status = 'completed'
      ),
      pipeline_first_sessions AS (
        SELECT id AS lead_id, service_name, service_price_cents,
          CASE WHEN stage = 'follow_up' AND NOT was_completed THEN appointment_at ELSE '' END AS appointment_at
        FROM matching_leads
        WHERE (stage = 'follow_up' AND NOT was_completed)
          OR ((stage = 'completed' OR was_completed)
            AND NOT EXISTS (SELECT 1 FROM completed_sessions WHERE lead_id = matching_leads.id))
      )
  `;
}

async function clientAppointments(db, id) {
  const [clients, appointments] = await db.batch([
    db.prepare('SELECT id, name, phone, email, first_contact_at, service_name FROM leads WHERE id = ? AND ' + isClient)
      .bind(id),
    db.prepare(`${sessionHistoryCtes(' WHERE leads.id = ?')},
      replaced_booking AS (
        SELECT booking.id
        FROM pipeline_first_sessions AS first
        JOIN client_appointments AS booking ON booking.lead_id = first.lead_id
          AND booking.appointment_at = first.appointment_at
          AND booking.service_name IS first.service_name
          AND booking.service_price_cents IS first.service_price_cents
        WHERE booking.status = 'cancelled'
        ORDER BY booking.id DESC LIMIT 1
      )
      SELECT id, appointment_at, status, service_name, service_price_cents, linked_to_lead
      FROM client_appointments
      WHERE lead_id = ? AND id IS NOT (SELECT id FROM replaced_booking)
      UNION ALL
      SELECT NULL, appointment_at, 'completed', service_name, service_price_cents, 1
      FROM pipeline_first_sessions
      UNION ALL
      SELECT NULL, appointment_at, 'scheduled', service_name, service_price_cents, 1
      FROM matching_leads WHERE stage = 'scheduled' AND appointment_at = ''
      ORDER BY appointment_at DESC, id DESC
    `).bind(id, id),
  ]);
  if (!clients.results.length) throw new RequestError(404, 'Cliente não encontrado.');
  return json({ client: clients.results[0], appointments: appointments.results });
}

async function addClientAppointment(db, id, data) {
  const date = dateField(data, 'appointment_at', 'data da sessão', true);
  if (!date) throw new RequestError(400, 'Indique a data e a hora da sessão.');
  const status = choice({ status: data.status ?? 'scheduled' }, 'status', ['scheduled', 'completed'], 'estado');
  const service = integer(data.service_id, 1, Number.MAX_SAFE_INTEGER, 'serviço');
  const row = await db.prepare(
    "INSERT INTO client_appointments (lead_id, appointment_at, status, service_name, service_price_cents)" +
    ' SELECT leads.id, ?, ?,' +
    ' CASE WHEN services.id IS NULL THEN leads.service_name ELSE services.name END,' +
    ' CASE WHEN services.id IS NULL THEN leads.service_price_cents ELSE services.price_cents END' +
    ' FROM leads LEFT JOIN services ON services.id = ? WHERE leads.id = ? AND ' + isClient +
    ' AND (? IS NULL OR services.active = 1)' +
    " AND NOT EXISTS (SELECT 1 FROM client_appointments WHERE lead_id = leads.id AND appointment_at = ? AND status <> 'cancelled')" +
    ' RETURNING id',
  ).bind(date, status, service, id, service, date).first();
  if (!row) throw new RequestError(409, 'Verifique se já existe uma sessão nesse horário e se o serviço continua disponível.');
  return json(row, 201);
}

async function listLeads(db, query) {
  const filters = [];
  const parameters = [];
  contactSearch(query, filters, parameters);
  matchAny('stage', query.getAll('stage').filter(stage => stages.includes(stage)), filters, parameters);
  matchAny('qualification', query.getAll('qualification').filter(value => qualifications.includes(value)), filters, parameters);
  matchAny('service_id', query.getAll('service').filter(id => /^[1-9]\d{0,14}$/.test(id)).map(Number), filters, parameters);
  const appointmentParameters = [];
  const appointment = dateRange(query, 'appointment', 'appointment_at', 'agendamento', appointmentParameters);
  const where = filters.length ? ' WHERE ' + filters.join(' AND ') : '';
  const boardWhere = appointment
    ? where + (where ? ' AND ' : ' WHERE ') + 'stage IN ' + appointmentStagesSql + ' AND ' + appointment
    : where;
  const boardParameters = [...parameters, ...appointmentParameters];
  const page = pageNumber(query);
  const pageSize = 60;
  const [leads, summary, realized] = await db.batch([
    db.prepare(
      'SELECT id, version, name, service_name, service_price_cents, stage, qualification, ' +
      'next_action, follow_up_on, first_contact_at, ' + visibleAppointment + ' AS appointment_at FROM leads' +
      boardWhere + " ORDER BY NULLIF(follow_up_on, '') ASC NULLS LAST, updated_at DESC, leads.id DESC LIMIT ? OFFSET ?",
    ).bind(...boardParameters, pageSize, (page - 1) * pageSize),
    db.prepare('SELECT stage, count(*) AS total, sum(service_price_cents) AS cents FROM leads' +
      boardWhere + ' GROUP BY stage').bind(...boardParameters),
    db.prepare(`${sessionHistoryCtes(where)},
      classified_sessions AS (
        SELECT session.appointment_at, session.service_price_cents, lead.service_price_cents AS lead_value,
          session.position = 1 AND NOT (lead.stage = 'follow_up' AND NOT lead.was_completed) AS is_first
        FROM completed_sessions AS session JOIN matching_leads AS lead ON lead.id = session.lead_id
      ),
      realized_sessions AS (
        SELECT appointment_at, is_first,
          coalesce(service_price_cents, CASE WHEN is_first THEN lead_value END, 0) AS cents
        FROM classified_sessions
        UNION ALL
        SELECT appointment_at, 1, coalesce(service_price_cents, 0)
        FROM pipeline_first_sessions
      )
      SELECT coalesce(sum(CASE WHEN is_first THEN cents ELSE 0 END), 0) AS first_cents,
        coalesce(sum(CASE WHEN NOT is_first THEN cents ELSE 0 END), 0) AS repeat_cents,
        coalesce(sum(cents), 0) AS total_cents, count(*) AS total_count
      FROM realized_sessions${appointment ? ' WHERE ' + appointment : ''}
    `).bind(...boardParameters),
  ]);
  const values = summary.results.filter(row => appointmentStages.includes(row.stage));
  return json({ leads: leads.results, totals: summary.results, values, realized: realized.results[0], page_size: pageSize });
}

function changedRecord(row) {
  if (!row) throw new RequestError(409, 'O registo foi alterado ou excluído. Atualize a página e tente novamente.');
  return json(row);
}

async function saveRecord(db, table, id, fields, values, data) {
  if (id === undefined) {
    const placeholders = fields.map(() => '?').join(', ');
    const row = await db.prepare('INSERT INTO ' + table + ' (id, ' + fields.join(', ') + ') VALUES (' +
      '(SELECT last_id + 1 FROM crm_record_sequences WHERE resource = ?), ' + placeholders + ') RETURNING id')
      .bind(table, ...values).first();
    return json(row, 201);
  }
  const version = integer(data.version, 1, Number.MAX_SAFE_INTEGER, 'versão', false);
  const updateTime = table === 'leads' ? ", updated_at = datetime('now')" : '';
  const clearService = table === 'leads' && data.service_id == null && data.clear_service === true
    ? ', service_name = NULL, service_price_cents = NULL' : '';
  const updates = fields.map((field, index) => [field, values[index]])
    .filter(([field]) => (field !== 'appointment_at' || appointmentStages.includes(data.stage)) &&
      (field !== 'first_contact_at' || data.first_contact_at !== undefined));
  const assignments = updates.map(([field]) => field + ' = ?');
  const row = await db.prepare('UPDATE ' + table + ' SET ' + assignments.join(', ') +
    ', version = version + 1' + updateTime + clearService + ' WHERE id = ? AND version = ? RETURNING id')
    .bind(...updates.map(([, value]) => value), id, version).first();
  return changedRecord(row);
}

export async function onRequest({ request, env, params }) {
  try {
    const path = params.path ?? [];
    const url = new URL(request.url);
    const { method } = request;
    const db = env.CRM_DB;
    const [resource, identifier] = path;
    if (!db || !env.CRM_ADMIN_PASSWORD || (env.CRM_SESSION_SECRET?.length ?? 0) < 32) {
      throw new RequestError(503, 'O CRM ainda não está configurado neste ambiente.');
    }
    const material = JSON.stringify([env.CRM_SESSION_SECRET, env.CRM_ADMIN_PASSWORD]);
    const key = await crypto.subtle.importKey('raw', encoder.encode(material), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const now = Math.floor(Date.now() / 1000);
    if (path.length === 1 && resource === 'login' && method === 'POST') return await login(request, env, key, now);
    const session = await activeSession(request, db, key, now);
    if (!session) throw new RequestError(401, 'Inicie sessão para continuar.');
    if (path.length === 1 && resource === 'session' && method === 'GET') return json({ authenticated: true });
    if (path.length === 1 && resource === 'logout' && method === 'POST') {
      await readJson(request);
      await db.prepare('DELETE FROM admin_sessions WHERE session_key = ?').bind(session).run();
      return json({ authenticated: false }, 200, { 'Set-Cookie': sessionCookie('', 0) });
    }
    if (path.length === 1 && resource === 'leads' && method === 'GET') return await listLeads(db, url.searchParams);
    if (path.length === 1 && resource === 'clients' && method === 'GET') return await listClients(db, url.searchParams);
    if (resource === 'clients' && /^[1-9]\d{0,14}$/.test(identifier) && path[2] === 'appointments') {
      const id = Number(identifier);
      if (path.length === 3 && method === 'GET') return await clientAppointments(db, id);
      if (path.length === 3 && method === 'POST') return await addClientAppointment(db, id, await readJson(request));
      if (path.length === 4 && method === 'PATCH' && /^[1-9]\d{0,14}$/.test(path[3])) {
        const data = await readJson(request);
        const status = choice(data, 'status', ['completed', 'cancelled'], 'estado');
        const row = await db.prepare(
          "UPDATE client_appointments SET status = ? WHERE id = ? AND lead_id = ? AND linked_to_lead = 0 AND status = 'scheduled' RETURNING id",
        ).bind(status, Number(path[3]), id).first();
        return changedRecord(row);
      }
    }
    if (path.length === 1 && resource === 'services' && method === 'GET') {
      const { results } = await db.prepare('SELECT * FROM services ORDER BY active DESC, name COLLATE NOCASE, id').all();
      return json({ services: results });
    }
    if (path.length === 1 && method === 'POST') {
      if (resource === 'leads') {
        const data = await readJson(request);
        return await saveRecord(db, 'leads', undefined, leadFields, await leadValues(data, db), data);
      }
      if (resource === 'services') {
        const data = await readJson(request);
        return await saveRecord(db, 'services', undefined, serviceFields, serviceValues(data), data);
      }
    }
    if (path.length === 3 && resource === 'leads' && path[2] === 'stage' && method === 'PATCH' &&
        /^[1-9]\d{0,14}$/.test(identifier)) {
      const data = await readJson(request);
      const stage = choice(data, 'stage', stages, 'etapa');
      const version = integer(data.version, 1, Number.MAX_SAFE_INTEGER, 'versão', false);
      const row = await db.prepare(
        'UPDATE leads SET stage = ?, appointment_at = CASE WHEN stage NOT IN ' + appointmentStagesSql +
        " AND ? THEN '' ELSE appointment_at END, version = version + 1, updated_at = datetime('now')" +
        ' WHERE id = ? AND version = ? RETURNING id',
      ).bind(stage, Number(appointmentStages.includes(stage)), Number(identifier), version).first();
      return changedRecord(row);
    }
    if (path.length === 2 && /^[1-9]\d{0,14}$/.test(identifier)) {
      const id = Number(identifier);
      if (resource === 'leads' && method === 'GET') {
        const [lead, history] = await db.batch([
          db.prepare('SELECT * FROM leads WHERE id = ?').bind(id),
          db.prepare('SELECT stage, qualification, created_at FROM lead_history WHERE lead_id = ? ORDER BY id DESC LIMIT 100').bind(id),
        ]);
        if (!lead.results.length) throw new RequestError(404, 'Lead não encontrado.');
        const record = lead.results[0];
        if (!appointmentStages.includes(record.stage)) record.appointment_at = '';
        return json({ lead: record, history: history.results });
      }
      if (resource === 'leads' && method === 'PATCH') {
        const data = await readJson(request);
        return await saveRecord(db, 'leads', id, leadFields, await leadValues(data, db), data);
      }
      if (resource === 'services' && method === 'PATCH') {
        const data = await readJson(request);
        return await saveRecord(db, 'services', id, serviceFields, serviceValues(data), data);
      }
      if ((resource === 'leads' || resource === 'services') && method === 'DELETE') {
        const data = await readJson(request);
        const version = integer(data.version, 1, Number.MAX_SAFE_INTEGER, 'versão', false);
        const row = await db.prepare('DELETE FROM ' + resource + ' WHERE id = ? AND version = ? RETURNING id')
          .bind(id, version).first();
        return changedRecord(row);
      }
    }
    return json({ error: 'Operação não encontrada.' }, 404);
  } catch (error) {
    if (error instanceof RequestError) return json({ error: error.message }, error.status);
    console.error('CRM operation failed', error.name);
    return json({ error: 'Não foi possível concluir o pedido. Tente novamente.' }, 500);
  }
}
