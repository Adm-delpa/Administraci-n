const express = require('express');
const { Pool } = require('pg');
const bcrypt = require('bcryptjs');
const path = require('path');
const https = require('https');
const querystring = require('querystring');
const zlib = require('zlib');
const multer = require('multer');
const XLSX = require('xlsx');
const cron = require('node-cron');
const ExcelJS = require('exceljs');
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10*1024*1024 } });

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ── MIDDLEWARE DE ACTIVIDAD AUTOMÁTICA ──
// Mapeo de rutas → descripción legible. Nuevos módulos solo necesitan agregarse aquí.
const ROUTE_LABELS = {
  'POST /api/login':                            null, // login se registra por separado con accion 'login'
  'POST /api/log':                              null, // evitar recursión
  'POST /api/pendientes-acreditacion':          { accion: 'pendiente_cargado',    label: (b) => `Cargó pendiente: ${b.concepto} ($${b.importe})` },
  'PUT /api/pendientes-acreditacion/:id/confirmar': { accion: 'pendiente_confirmado', label: (b,p) => `Confirmó pendiente #${p.id}` },
  'POST /api/chess/saldos':                     { accion: 'chess_cc_import',        label: () => `Importó saldos desde Chess ERP (cuentas corrientes)` },
  'POST /api/chess/sync':                       { accion: 'chess_import',           label: (b) => `Importó Chess ERP (${b.desde} al ${b.hasta})` },
  'POST /api/repartidores/conciliacion':        { accion: 'repartidores_conciliacion', label: (b) => `Rendición repartidores: ${b.accion} (${(b.keys||[]).length} ítems)${b.nota ? ' — ' + b.nota : ''}` },
  'POST /api/tickets':                          { accion: 'ticket_creado',          label: (b) => `Creó ticket: ${b.titulo}` },
  'PUT /api/tickets/:id/proceso':               { accion: 'ticket_en_proceso',     label: (b,p) => `Pasó ticket #${p.id} a en proceso` },
  'POST /api/tickets/:id/notas':                { accion: 'ticket_nota',           label: (b,p) => `Nota en ticket #${p.id}: ${(b.texto||'').slice(0,80)}` },
  'PUT /api/tickets/:id/finalizar':             { accion: 'ticket_finalizado',     label: (b,p) => `Finalizó ticket #${p.id} (${b.resuelto?'resuelto':'no resuelto'})` },
};

function matchRoute(method, url) {
  const path = url.split('?')[0];
  for (const key of Object.keys(ROUTE_LABELS)) {
    const [m, pattern] = key.split(' ');
    if (m !== method) continue;
    const regex = new RegExp('^' + pattern.replace(/:[^/]+/g, '([^/]+)') + '$');
    const match = path.match(regex);
    if (match) {
      const paramNames = [...pattern.matchAll(/:([^/]+)/g)].map(x => x[1]);
      const params = {};
      paramNames.forEach((n, i) => { params[n] = match[i + 1]; });
      return { config: ROUTE_LABELS[key], params };
    }
  }
  return null;
}

app.use((req, res, next) => {
  if (!['POST','PUT','DELETE'].includes(req.method)) return next();
  const matched = matchRoute(req.method, req.url);
  if (!matched || matched.config === null) return next();
  const { config, params } = matched;
  const origJson = res.json.bind(res);
  res.json = function(data) {
    if (res.statusCode < 300) {
      const body = req.body || {};
      const username = body.username || body.adminUsername;
      const nombre = body.nombre || null;
      if (username && config) {
        try {
          const detalle = config.label(body, params);
          pool.query('INSERT INTO activity_log (username, nombre, accion, detalle) VALUES ($1,$2,$3,$4)',
            [username, nombre, config.accion, detalle]).catch(() => {});
        } catch(e) {}
      }
    }
    return origJson(data);
  };
  next();
});

// ── BASE DE DATOS ──
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL ? {
    rejectUnauthorized: false,
    checkServerIdentity: () => undefined,
  } : false
});

// Inicializar tablas
async function initDB() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS usuarios (
        id SERIAL PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        rol VARCHAR(20) NOT NULL DEFAULT 'vista',
        nombre VARCHAR(100),
        created_at TIMESTAMP DEFAULT NOW()
      );

      ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS modulos JSONB DEFAULT NULL;
      ALTER TABLE usuarios ADD COLUMN IF NOT EXISTS sectores_asistencia JSONB DEFAULT NULL;
      ALTER TABLE asistencia_registros ADD COLUMN IF NOT EXISTS adjunto_url TEXT DEFAULT NULL;
      DO $$ BEGIN
        IF (SELECT data_type FROM information_schema.columns WHERE table_name='usuarios' AND column_name='modulos') = 'ARRAY' THEN
          ALTER TABLE usuarios ALTER COLUMN modulos TYPE JSONB USING NULL;
        END IF;
      END $$;

      CREATE TABLE IF NOT EXISTS datos_modulos (
        id SERIAL PRIMARY KEY,
        modulo VARCHAR(50) NOT NULL,
        periodo VARCHAR(10) NOT NULL,
        datos JSONB NOT NULL,
        updated_at TIMESTAMP DEFAULT NOW(),
        UNIQUE(modulo, periodo)
      );
      ALTER TABLE datos_modulos ALTER COLUMN periodo TYPE VARCHAR(100);

      CREATE TABLE IF NOT EXISTS pendientes_acreditacion (
        id SERIAL PRIMARY KEY,
        concepto VARCHAR(200) NOT NULL,
        importe NUMERIC(14,2) NOT NULL,
        detalle TEXT,
        cargado_por VARCHAR(50) NOT NULL,
        cargado_por_nombre VARCHAR(100),
        cargado_at TIMESTAMP DEFAULT NOW(),
        confirmado_por VARCHAR(50),
        confirmado_por_nombre VARCHAR(100),
        confirmado_at DATE,
        estado VARCHAR(20) DEFAULT 'pendiente',
        importe_real NUMERIC(14,2)
      );
      CREATE TABLE IF NOT EXISTS pendientes_acreditacion_notas (
        id SERIAL PRIMARY KEY,
        pendiente_id INTEGER REFERENCES pendientes_acreditacion(id) ON DELETE CASCADE,
        texto TEXT NOT NULL,
        username VARCHAR(50) NOT NULL,
        nombre VARCHAR(100),
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE pendientes_acreditacion ADD COLUMN IF NOT EXISTS importe_real NUMERIC(14,2);
      ALTER TABLE pendientes_acreditacion ADD COLUMN IF NOT EXISTS comprobante_nombre VARCHAR(200);
      ALTER TABLE pendientes_acreditacion ADD COLUMN IF NOT EXISTS comprobante_data TEXT;

      CREATE TABLE IF NOT EXISTS activity_log (
        id SERIAL PRIMARY KEY,
        username VARCHAR(50) NOT NULL,
        nombre VARCHAR(100),
        accion VARCHAR(100) NOT NULL,
        detalle TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS modulo_visto (
        username VARCHAR(50) NOT NULL,
        modulo VARCHAR(50) NOT NULL,
        last_seen_at TIMESTAMP DEFAULT NOW(),
        PRIMARY KEY (username, modulo)
      );

      CREATE TABLE IF NOT EXISTS tickets (
        id SERIAL PRIMARY KEY,
        tipo VARCHAR(50) NOT NULL,
        titulo VARCHAR(200) NOT NULL,
        descripcion TEXT,
        num_cliente VARCHAR(50),
        nombre_cliente VARCHAR(200),
        alta_nombre VARCHAR(100),
        alta_telefono VARCHAR(50),
        alta_fantasia VARCHAR(200),
        alta_direccion VARCHAR(200),
        alta_localidad VARCHAR(100),
        alta_rubro VARCHAR(100),
        chq_motivo VARCHAR(100),
        chq_banco VARCHAR(100),
        chq_suc VARCHAR(50),
        chq_numero VARCHAR(100),
        chq_fecha_conf DATE,
        chq_fecha_cobro DATE,
        chq_importe NUMERIC(14,2),
        asignado_a VARCHAR(50),
        asignado_a_nombre VARCHAR(100),
        cargado_por VARCHAR(50) NOT NULL,
        cargado_por_nombre VARCHAR(100),
        cargado_at TIMESTAMP DEFAULT NOW(),
        estado VARCHAR(20) DEFAULT 'abierto',
        en_proceso_at TIMESTAMP,
        resuelto BOOLEAN,
        motivo_cierre TEXT,
        cerrado_por VARCHAR(50),
        cerrado_por_nombre VARCHAR(100),
        cerrado_at TIMESTAMP
      );

      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS alta_fantasia VARCHAR(500);
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS chq_motivo VARCHAR(500);
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS chq_banco VARCHAR(500);
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS chq_suc VARCHAR(500);
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS chq_numero VARCHAR(500);
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS chq_fecha_conf DATE;
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS chq_fecha_cobro DATE;
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS chq_importe NUMERIC(14,2);
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS cierre_imagen TEXT;
      ALTER TABLE tickets ADD COLUMN IF NOT EXISTS tel_contacto VARCHAR(100);

      CREATE TABLE IF NOT EXISTS ticket_notas (
        id SERIAL PRIMARY KEY,
        ticket_id INTEGER NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
        texto TEXT NOT NULL,
        autor VARCHAR(50) NOT NULL,
        autor_nombre VARCHAR(100),
        imagen TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE ticket_notas ADD COLUMN IF NOT EXISTS imagen TEXT;
      ALTER TABLE tareas ADD COLUMN IF NOT EXISTS descripcion TEXT;
      ALTER TABLE tareas ADD COLUMN IF NOT EXISTS dia_semana INTEGER;
      ALTER TABLE tareas ADD COLUMN IF NOT EXISTS completada BOOLEAN DEFAULT false;

      CREATE TABLE IF NOT EXISTS tareas_categorias (
        id SERIAL PRIMARY KEY,
        nombre TEXT NOT NULL,
        color TEXT DEFAULT '#1E6FD9',
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS tareas (
        id SERIAL PRIMARY KEY,
        nombre TEXT NOT NULL,
        prioridad TEXT DEFAULT 'Media',
        tipo TEXT DEFAULT 'diaria',
        fecha_inicio TEXT,
        dia_del_mes INTEGER,
        proxima_fecha TEXT,
        responsable TEXT DEFAULT 'cualquiera',
        categoria_id INTEGER REFERENCES tareas_categorias(id) ON DELETE SET NULL,
        descripcion TEXT,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS tareas_subtareas (
        id SERIAL PRIMARY KEY,
        tarea_id INTEGER REFERENCES tareas(id) ON DELETE CASCADE,
        texto TEXT NOT NULL,
        orden INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS tareas_historial (
        id SERIAL PRIMARY KEY,
        tarea_id INTEGER,
        nombre_tarea TEXT NOT NULL,
        fecha TEXT NOT NULL,
        hora TEXT,
        persona TEXT NOT NULL,
        tipo TEXT,
        responsable_tarea TEXT,
        a_tiempo BOOLEAN DEFAULT true,
        dias_atraso INTEGER DEFAULT 0,
        created_at TIMESTAMPTZ DEFAULT NOW()
      );

      ALTER TABLE tareas_historial ADD COLUMN IF NOT EXISTS proxima_anterior TEXT;

      CREATE TABLE IF NOT EXISTS tareas_subtareas_estado (
        subtarea_id INTEGER REFERENCES tareas_subtareas(id) ON DELETE CASCADE,
        fecha TEXT NOT NULL,
        completada BOOLEAN DEFAULT false,
        PRIMARY KEY (subtarea_id, fecha)
      );

      CREATE TABLE IF NOT EXISTS cuentas_pagar (
        id SERIAL PRIMARY KEY,
        acreencia VARCHAR(50),
        razon_social VARCHAR(200) NOT NULL,
        comprobante VARCHAR(100) NOT NULL,
        fecha DATE,
        cuotas VARCHAR(50),
        vence DATE,
        total NUMERIC(14,2) DEFAULT 0,
        pagado NUMERIC(14,2) DEFAULT 0,
        saldo NUMERIC(14,2) DEFAULT 0,
        vencido BOOLEAN DEFAULT false
      );

      CREATE TABLE IF NOT EXISTS cuentas_pagar_sync (
        id SERIAL PRIMARY KEY,
        archivo VARCHAR(200),
        filas INTEGER,
        subido_por VARCHAR(100),
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS asistencia_empleados (
        id SERIAL PRIMARY KEY,
        nombre VARCHAR(200) NOT NULL,
        legajo VARCHAR(50),
        sucursal VARCHAR(100),
        area VARCHAR(100),
        activo BOOLEAN DEFAULT true,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS asistencia_no_laborables (
        id SERIAL PRIMARY KEY,
        fecha DATE NOT NULL UNIQUE,
        motivo VARCHAR(200) NOT NULL
      );

      CREATE TABLE IF NOT EXISTS asistencia_registros (
        id SERIAL PRIMARY KEY,
        empleado_id INTEGER REFERENCES asistencia_empleados(id) ON DELETE CASCADE,
        fecha DATE NOT NULL,
        tipo VARCHAR(30) NOT NULL DEFAULT 'presente',
        hora_entrada TIME,
        hora_salida TIME,
        hs_trabajadas NUMERIC(5,1),
        observaciones TEXT,
        UNIQUE(empleado_id, fecha)
      );

    `);

    // Ampliar campos de texto de tickets a VARCHAR(500)
    const ticketCols = ['tipo','titulo','num_cliente','nombre_cliente','alta_nombre','alta_telefono',
      'alta_fantasia','alta_direccion','alta_localidad','alta_rubro','chq_motivo','chq_banco',
      'chq_suc','chq_numero','asignado_a_nombre','cargado_por_nombre','cerrado_por_nombre'];
    for (const col of ticketCols) {
      try { await client.query(`ALTER TABLE tickets ALTER COLUMN ${col} TYPE VARCHAR(500)`); }
      catch(e) { /* columna ya es suficientemente grande o no existe aún */ }
    }

    // Crear usuarios por defecto si no existen
    const adminExists = await client.query("SELECT id FROM usuarios WHERE username='admin'");
    if (adminExists.rows.length === 0) {
      const hashAdmin = await bcrypt.hash('admin2024', 10);
      const hashMario = await bcrypt.hash('mario2024', 10);
      await client.query(`
        INSERT INTO usuarios (username, password_hash, rol, nombre) VALUES
        ('admin', $1, 'admin', 'Administrador'),
        ('mario', $2, 'vista', 'Mario')
      `, [hashAdmin, hashMario]);
      console.log('Usuarios por defecto creados.');
    }
    console.log('Base de datos inicializada.');
  } finally {
    client.release();
  }
}

// ── AUTH ──
app.post('/api/login', async (req, res) => {
  const { username, password } = req.body;
  if (!username || !password) return res.status(400).json({ error: 'Datos incompletos' });
  try {
    const result = await pool.query('SELECT * FROM usuarios WHERE LOWER(username)=LOWER($1)', [username]);
    if (result.rows.length === 0) return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
    const user = result.rows[0];
    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: 'Usuario o contraseña incorrectos' });
    res.json({ ok: true, username: user.username, rol: user.rol, nombre: user.nombre, modulos: user.modulos || null, sectores_asistencia: user.sectores_asistencia || null });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error del servidor' });
  }
});

// ── DATOS MÓDULOS ──

// Guardar datos de un período
app.post('/api/datos/:modulo', async (req, res) => {
  const { modulo } = req.params;
  // revBase (opcional): datos.rev que tenía quien guarda. Si ya cambió, otro guardó antes: 409 y no se pisa.
  const { periodo, datos, revBase } = req.body;
  if (!periodo || !datos) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const result = await pool.query(`
      INSERT INTO datos_modulos (modulo, periodo, datos, updated_at)
      VALUES ($1, $2, $3, NOW())
      ON CONFLICT (modulo, periodo) DO UPDATE SET datos=$3, updated_at=NOW()
      WHERE $4::text IS NULL OR COALESCE(datos_modulos.datos->>'rev','') = $4::text
    `, [modulo, periodo, JSON.stringify(datos), revBase === undefined ? null : revBase]);
    if (!result.rowCount) return res.status(409).json({ error: 'Otra persona guardó cambios' });
    res.json({ ok: true });
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al guardar' });
  }
});

// Leer todos los períodos de un módulo
app.get('/api/datos/:modulo', async (req, res) => {
  const { modulo } = req.params;
  try {
    const result = await pool.query(
      'SELECT periodo, datos, updated_at FROM datos_modulos WHERE modulo=$1 ORDER BY periodo ASC',
      [modulo]
    );
    const out = {};
    result.rows.forEach(r => { out[r.periodo] = r.datos; });
    res.json(out);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Error al leer' });
  }
});

// Borrar un período
app.delete('/api/datos/:modulo/:periodo', async (req, res) => {
  const { modulo, periodo } = req.params;
  try {
    await pool.query('DELETE FROM datos_modulos WHERE modulo=$1 AND periodo=$2', [modulo, periodo]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al borrar' });
  }
});

// Eliminar resultados específicos por fingerprint de todos los períodos
app.post('/api/datos/:modulo/eliminar-registros', async (req, res) => {
  const { modulo } = req.params;
  const { fingerprints } = req.body; // array de strings "fecha|importe|desc60"
  if (!fingerprints || !fingerprints.length) return res.status(400).json({ error: 'Faltan fingerprints' });
  try {
    const result = await pool.query('SELECT periodo, datos FROM datos_modulos WHERE modulo=$1', [modulo]);
    let totalEliminados = 0;
    for (const row of result.rows) {
      const datos = row.datos;
      if (!datos.resultados) continue;
      const antes = datos.resultados.length;
      datos.resultados = datos.resultados.filter(r => {
        const fp = (r.fecha||'')+'|'+r.importe+'|'+(r.desc||'').slice(0,60);
        return !fingerprints.includes(fp);
      });
      if (datos.resultados.length < antes) {
        totalEliminados += antes - datos.resultados.length;
        await pool.query('UPDATE datos_modulos SET datos=$1, updated_at=NOW() WHERE modulo=$2 AND periodo=$3',
          [JSON.stringify(datos), modulo, row.periodo]);
      }
    }
    res.json({ ok: true, eliminados: totalEliminados });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cambiar contraseña
app.post('/api/cambiar-password', async (req, res) => {
  const { username, password_actual, password_nueva } = req.body;
  try {
    const result = await pool.query('SELECT * FROM usuarios WHERE username=$1', [username]);
    if (!result.rows.length) return res.status(404).json({ error: 'Usuario no encontrado' });
    const valid = await bcrypt.compare(password_actual, result.rows[0].password_hash);
    if (!valid) return res.status(401).json({ error: 'Contraseña actual incorrecta' });
    const hash = await bcrypt.hash(password_nueva, 10);
    await pool.query('UPDATE usuarios SET password_hash=$1 WHERE username=$2', [hash, username]);
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error al cambiar contraseña' });
  }
});

// ── ADMIN USUARIOS ──

async function esAdmin(username) {
  const r = await pool.query("SELECT rol FROM usuarios WHERE username=$1", [username]);
  return r.rows.length > 0 && r.rows[0].rol === 'admin';
}

app.get('/api/usuarios', async (req, res) => {
  const adminUsername = req.headers['x-admin'];
  if (!adminUsername || !(await esAdmin(adminUsername))) return res.status(403).json({ error: 'Sin permiso' });
  try {
    const r = await pool.query('SELECT id, username, nombre, rol, modulos, sectores_asistencia, created_at FROM usuarios ORDER BY created_at ASC');
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: 'Error al listar usuarios' }); }
});

app.post('/api/usuarios', async (req, res) => {
  const { adminUsername, nombre, username, password, rol } = req.body;
  if (!adminUsername || !(await esAdmin(adminUsername))) return res.status(403).json({ error: 'Sin permiso' });
  if (!nombre || !username || !password || !rol) return res.status(400).json({ error: 'Faltan datos' });
  if (password.length < 6) return res.status(400).json({ error: 'Contraseña muy corta' });
  try {
    const hash = await bcrypt.hash(password, 10);
    await pool.query('INSERT INTO usuarios (username, password_hash, rol, nombre) VALUES ($1,$2,$3,$4)', [username, hash, rol, nombre]);
    res.json({ ok: true });
  } catch(e) {
    if (e.code === '23505') return res.status(400).json({ error: 'El usuario ya existe' });
    res.status(500).json({ error: 'Error al crear usuario' });
  }
});

app.put('/api/usuarios/:username', async (req, res) => {
  const { adminUsername, nombre, newUsername } = req.body;
  const { username } = req.params;
  if (!adminUsername || !(await esAdmin(adminUsername))) return res.status(403).json({ error: 'Sin permiso' });
  if (!nombre && !newUsername) return res.status(400).json({ error: 'Nada que actualizar' });
  try {
    if (newUsername && newUsername !== username) {
      const exists = await pool.query('SELECT id FROM usuarios WHERE username=$1', [newUsername]);
      if (exists.rows.length) return res.status(400).json({ error: 'El usuario ya existe' });
      await pool.query('UPDATE usuarios SET username=$1, nombre=$2 WHERE username=$3', [newUsername, nombre||null, username]);
    } else {
      await pool.query('UPDATE usuarios SET nombre=$1 WHERE username=$2', [nombre||null, username]);
    }
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al actualizar usuario' }); }
});

app.put('/api/usuarios/:username/modulos', async (req, res) => {
  const { adminUsername, modulos } = req.body;
  const { username } = req.params;
  if (!adminUsername || !(await esAdmin(adminUsername))) return res.status(403).json({ error: 'Sin permiso' });
  try {
    await pool.query('UPDATE usuarios SET modulos=$1 WHERE username=$2', [modulos ? JSON.stringify(modulos) : null, username]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al actualizar módulos' }); }
});

app.put('/api/usuarios/:username/sectores-asistencia', async (req, res) => {
  const { adminUsername, sectores } = req.body;
  const { username } = req.params;
  if (!adminUsername || !(await esAdmin(adminUsername))) return res.status(403).json({ error: 'Sin permiso' });
  try {
    await pool.query('UPDATE usuarios SET sectores_asistencia=$1 WHERE username=$2', [sectores && sectores.length ? JSON.stringify(sectores) : null, username]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al actualizar sectores' }); }
});

app.post('/api/usuarios/reset-password', async (req, res) => {
  const { adminUsername, targetUsername, nuevaPassword } = req.body;
  if (!adminUsername || !(await esAdmin(adminUsername))) return res.status(403).json({ error: 'Sin permiso' });
  if (!targetUsername || !nuevaPassword) return res.status(400).json({ error: 'Faltan datos' });
  if (nuevaPassword.length < 6) return res.status(400).json({ error: 'Contraseña muy corta' });
  try {
    const hash = await bcrypt.hash(nuevaPassword, 10);
    const r = await pool.query('UPDATE usuarios SET password_hash=$1 WHERE username=$2', [hash, targetUsername]);
    if (r.rowCount === 0) return res.status(404).json({ error: 'Usuario no encontrado' });
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al resetear contraseña' }); }
});

// helper interno de log
async function log(username, nombre, accion, detalle) {
  try { await pool.query('INSERT INTO activity_log (username, nombre, accion, detalle) VALUES ($1,$2,$3,$4)', [username, nombre||null, accion, detalle||null]); } catch(e) {}
}

// ── PENDIENTES ACREDITACIÓN ──

app.get('/api/pendientes-acreditacion', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM pendientes_acreditacion ORDER BY estado ASC, cargado_at DESC');
    const notas = await pool.query('SELECT * FROM pendientes_acreditacion_notas ORDER BY created_at ASC');
    const notasMap = {};
    notas.rows.forEach(n => { if(!notasMap[n.pendiente_id]) notasMap[n.pendiente_id]=[]; notasMap[n.pendiente_id].push(n); });
    res.json(r.rows.map(row => ({ ...row, notas: notasMap[row.id] || [] })));
  } catch(e) { res.status(500).json({ error: 'Error al leer' }); }
});

app.post('/api/pendientes-acreditacion', async (req, res) => {
  const { concepto, importe, detalle, username, nombre } = req.body;
  if (!concepto || !importe || !username) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const r = await pool.query(
      'INSERT INTO pendientes_acreditacion (concepto, importe, detalle, cargado_por, cargado_por_nombre) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [concepto, importe, detalle||null, username, nombre||username]
    );
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: 'Error al guardar' }); }
});

app.put('/api/pendientes-acreditacion/:id/confirmar', async (req, res) => {
  const { username, nombre, importe_real, comprobante_nombre, comprobante_data } = req.body;
  const { id } = req.params;
  if (!username) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const r = await pool.query(
      'UPDATE pendientes_acreditacion SET estado=$1, confirmado_por=$2, confirmado_por_nombre=$3, confirmado_at=CURRENT_DATE, importe_real=$5, comprobante_nombre=$6, comprobante_data=$7 WHERE id=$4 RETURNING id,concepto,importe,detalle,estado,cargado_por,cargado_por_nombre,cargado_at,confirmado_por,confirmado_por_nombre,confirmado_at,importe_real,comprobante_nombre',
      ['confirmado', username, nombre||username, id, importe_real||null, comprobante_nombre||null, comprobante_data||null]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'No encontrado' });
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: 'Error al confirmar' }); }
});

app.get('/api/pendientes-acreditacion/:id/comprobante', async (req, res) => {
  try {
    const r = await pool.query('SELECT comprobante_nombre, comprobante_data FROM pendientes_acreditacion WHERE id=$1', [req.params.id]);
    if (!r.rows.length || !r.rows[0].comprobante_data) return res.status(404).json({ error: 'Sin comprobante' });
    const { comprobante_nombre, comprobante_data } = r.rows[0];
    const matches = comprobante_data.match(/^data:([^;]+);base64,(.+)$/);
    if (!matches) return res.status(400).json({ error: 'Formato inválido' });
    const mimeType = matches[1];
    const buffer = Buffer.from(matches[2], 'base64');
    res.setHeader('Content-Type', mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${comprobante_nombre || 'comprobante'}"`);
    res.send(buffer);
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

app.delete('/api/pendientes-acreditacion/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM pendientes_acreditacion WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al eliminar' }); }
});

app.post('/api/pendientes-acreditacion/:id/notas', async (req, res) => {
  const { texto, username, nombre } = req.body;
  const { id } = req.params;
  if (!texto || !username) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const r = await pool.query(
      'INSERT INTO pendientes_acreditacion_notas (pendiente_id, texto, username, nombre) VALUES ($1,$2,$3,$4) RETURNING *',
      [id, texto, username, nombre||username]
    );
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: 'Error al guardar nota' }); }
});

app.delete('/api/pendientes-acreditacion/:id', async (req, res) => {
  const { id } = req.params;
  try {
    await pool.query('DELETE FROM pendientes_acreditacion WHERE id=$1 AND estado=$2', [id, 'pendiente']);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al borrar' }); }
});

// ── TICKETS ──

app.get('/api/tickets', async (req, res) => {
  const { estado, tipo, asignado } = req.query;
  try {
    let where = [];
    let params = [];
    if (estado === 'activos') { where.push(`t.estado != 'finalizado'`); }
    else if (estado) { params.push(estado); where.push(`t.estado=$${params.length}`); }
    if (tipo) { params.push(tipo); where.push(`t.tipo=$${params.length}`); }
    if (asignado) { params.push(asignado); where.push(`t.asignado_a=$${params.length}`); }
    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const r = await pool.query(`
      SELECT t.*,
        GREATEST(
          t.cargado_at,
          t.en_proceso_at,
          (SELECT MAX(n.created_at) FROM ticket_notas n WHERE n.ticket_id = t.id)
        ) AS ultimo_movimiento
      FROM tickets t ${whereClause} ORDER BY t.cargado_at DESC`, params);
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: 'Error al leer tickets' }); }
});

app.get('/api/tickets/:id', async (req, res) => {
  try {
    const t = await pool.query('SELECT * FROM tickets WHERE id=$1', [req.params.id]);
    if (!t.rows.length) return res.status(404).json({ error: 'No encontrado' });
    const notas = await pool.query('SELECT * FROM ticket_notas WHERE ticket_id=$1 ORDER BY created_at ASC', [req.params.id]);
    res.json({ ...t.rows[0], notas: notas.rows });
  } catch(e) { res.status(500).json({ error: 'Error al leer ticket' }); }
});

app.post('/api/tickets', async (req, res) => {
  const { tipo, titulo, descripcion, num_cliente, nombre_cliente, tel_contacto,
          alta_nombre, alta_telefono, alta_fantasia, alta_direccion, alta_localidad, alta_rubro,
          chq_motivo, chq_banco, chq_suc, chq_numero, chq_fecha_conf, chq_fecha_cobro, chq_importe,
          asignado_a, asignado_a_nombre, username, nombre } = req.body;
  if (!tipo || !titulo || !username) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const r = await pool.query(`
      INSERT INTO tickets (tipo, titulo, descripcion, num_cliente, nombre_cliente, tel_contacto,
        alta_nombre, alta_telefono, alta_fantasia, alta_direccion, alta_localidad, alta_rubro,
        chq_motivo, chq_banco, chq_suc, chq_numero, chq_fecha_conf, chq_fecha_cobro, chq_importe,
        asignado_a, asignado_a_nombre, cargado_por, cargado_por_nombre)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23) RETURNING *`,
      [tipo, titulo, descripcion||null, num_cliente||null, nombre_cliente||null, tel_contacto||null,
       alta_nombre||null, alta_telefono||null, alta_fantasia||null, alta_direccion||null, alta_localidad||null, alta_rubro||null,
       chq_motivo||null, chq_banco||null, chq_suc||null, chq_numero||null, chq_fecha_conf||null, chq_fecha_cobro||null, chq_importe||null,
       asignado_a||null, asignado_a_nombre||null, username, nombre||username]);
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: 'Error al crear ticket' }); }
});

app.put('/api/tickets/:id/proceso', async (req, res) => {
  const { username, nombre } = req.body || {};
  try {
    const r = await pool.query(
      `UPDATE tickets SET estado='en_proceso', en_proceso_at=NOW() WHERE id=$1 AND estado='abierto' RETURNING *`,
      [req.params.id]);
    if (!r.rows.length) return res.status(400).json({ error: 'No se puede cambiar estado' });
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: 'Error al actualizar' }); }
});

app.post('/api/tickets/:id/notas', async (req, res) => {
  const { texto, username, nombre, imagen } = req.body;
  if (!texto || !username) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const r = await pool.query(
      'INSERT INTO ticket_notas (ticket_id, texto, autor, autor_nombre, imagen) VALUES ($1,$2,$3,$4,$5) RETURNING *',
      [req.params.id, texto, username, nombre||username, imagen||null]);
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: 'Error al guardar nota' }); }
});

app.put('/api/tickets/:id/finalizar', async (req, res) => {
  const { resuelto, motivo_cierre, username, nombre, cierre_imagen } = req.body;
  if (resuelto === undefined || !motivo_cierre || !username) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const r = await pool.query(
      `UPDATE tickets SET estado='finalizado', resuelto=$1, motivo_cierre=$2,
       cerrado_por=$3, cerrado_por_nombre=$4, cerrado_at=NOW(), cierre_imagen=$6
       WHERE id=$5 AND estado='en_proceso' RETURNING *`,
      [resuelto, motivo_cierre, username, nombre||username, req.params.id, cierre_imagen||null]);
    if (!r.rows.length) return res.status(400).json({ error: 'No se puede finalizar' });
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: 'Error al finalizar' }); }
});

app.patch('/api/tickets/:id/reasignar', async (req, res) => {
  const { asignado_a, asignado_a_nombre, reasignado_por_nombre } = req.body;
  if (!asignado_a) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const t = await pool.query(
      'UPDATE tickets SET asignado_a=$1, asignado_a_nombre=$2 WHERE id=$3 RETURNING *',
      [asignado_a, asignado_a_nombre, req.params.id]
    );
    if (!t.rows.length) return res.status(404).json({ error: 'No encontrado' });
    const anterior = t.rows[0].asignado_a_nombre || 'Sin asignar';
    await pool.query(
      'INSERT INTO ticket_notas (ticket_id, autor, autor_nombre, texto) VALUES ($1,$2,$3,$4)',
      [req.params.id, 'sistema', 'Sistema',
       `Reasignado a ${asignado_a_nombre} (antes: ${anterior}) por ${reasignado_por_nombre}`]
    );
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al reasignar' }); }
});

app.delete('/api/tickets/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM tickets WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error al eliminar' }); }
});

app.get('/api/usuarios-lista', async (req, res) => {
  try {
    const r = await pool.query('SELECT username, nombre FROM usuarios ORDER BY nombre ASC');
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

// ── NOVEDADES (notificaciones por módulo) ──

app.get('/api/novedades/pendientes', async (req, res) => {
  const { username } = req.query;
  if (!username) return res.status(400).json({ error: 'Falta username' });
  try {
    // Buscar el last_seen del usuario para este módulo
    const visto = await pool.query(
      'SELECT last_seen_at FROM modulo_visto WHERE username=$1 AND modulo=$2',
      [username, 'pendientes-acreditacion']
    );
    const lastSeen = visto.rows.length ? visto.rows[0].last_seen_at : null;

    // Contar items más nuevos que su last_seen (tanto cargados como confirmados)
    let count = 0;
    if (!lastSeen) {
      // Nunca entró: cualquier item es novedad
      const r = await pool.query('SELECT COUNT(*) FROM pendientes_acreditacion');
      count = parseInt(r.rows[0].count);
    } else {
      const r = await pool.query(
        `SELECT COUNT(*) FROM pendientes_acreditacion
         WHERE cargado_at > $1
            OR (confirmado_at IS NOT NULL AND confirmado_at::timestamp > $1)`,
        [lastSeen]
      );
      count = parseInt(r.rows[0].count);
    }
    res.json({ novedades: count });
  } catch(e) {
    console.error(e);
    res.status(500).json({ error: 'Error al consultar novedades' });
  }
});

app.post('/api/novedades/pendientes/marcar-visto', async (req, res) => {
  const { username } = req.body;
  if (!username) return res.status(400).json({ error: 'Falta username' });
  try {
    await pool.query(
      `INSERT INTO modulo_visto (username, modulo, last_seen_at) VALUES ($1, $2, NOW())
       ON CONFLICT (username, modulo) DO UPDATE SET last_seen_at=NOW()`,
      [username, 'pendientes-acreditacion']
    );
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: 'Error al marcar visto' });
  }
});

// ── ACTIVITY LOG ──

app.post('/api/log', async (req, res) => {
  const { username, nombre, accion, detalle } = req.body;
  if (!username || !accion) return res.status(400).json({ error: 'Faltan datos' });
  try {
    await pool.query('INSERT INTO activity_log (username, nombre, accion, detalle) VALUES ($1,$2,$3,$4)', [username, nombre||null, accion, detalle||null]);
    res.json({ ok: true });
  } catch(e) {
    res.status(500).json({ error: 'Error al guardar log' });
  }
});

app.get('/api/log', async (req, res) => {
  const adminUsername = req.headers['x-admin'];
  if (!adminUsername || !(await esAdmin(adminUsername))) return res.status(403).json({ error: 'Sin permiso' });
  const { usuario, desde, hasta, limit } = req.query;
  try {
    let where = [];
    let params = [];
    if (usuario) { params.push(usuario); where.push(`username=$${params.length}`); }
    if (desde) { params.push(desde); where.push(`created_at >= $${params.length}::date`); }
    if (hasta) { params.push(hasta); where.push(`created_at < ($${params.length}::date + interval '1 day')`); }
    const whereClause = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const lim = Math.min(parseInt(limit)||200, 500);
    const r = await pool.query(`SELECT id, username, nombre, accion, detalle, created_at FROM activity_log ${whereClause} ORDER BY created_at DESC LIMIT ${lim}`, params);
    res.json(r.rows);
  } catch(e) {
    console.error(e);
    res.status(500).json({ error: 'Error al leer log' });
  }
});

// ── FERIADOS ARGENTINA ──

app.get('/api/feriados/:year', async (req, res) => {
  const { year } = req.params;
  try {
    const result = await httpsRequest({
      hostname: 'api.argentinadatos.com',
      path: `/v1/feriados/${year}`,
      method: 'GET',
      headers: { 'Accept': 'application/json' }
    });
    const data = JSON.parse(result.body);
    // Devolver solo las fechas como array de strings YYYY-MM-DD
    const fechas = data.map(f => f.fecha).filter(Boolean);
    res.json({ ok: true, feriados: fechas });
  } catch(e) {
    console.error('Error feriados:', e);
    res.status(500).json({ error: 'No se pudieron obtener los feriados' });
  }
});

// ── CHESS ERP INTEGRATION ──

function httpsRequest(options, body) {
  const binary = options.binary;
  return new Promise((resolve, reject) => {
    const req = https.request(options, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        const encoding = (res.headers['content-encoding'] || '').toLowerCase();
        const finish = (buf) => resolve({ status: res.statusCode, headers: res.headers, body: binary ? buf : buf.toString('utf8') });
        if (encoding === 'gzip') zlib.gunzip(raw, (err, buf) => err ? finish(raw) : finish(buf));
        else if (encoding === 'deflate') zlib.inflate(raw, (err, buf) => err ? finish(raw) : finish(buf));
        else finish(raw);
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

app.post('/api/chess/sync', async (req, res) => {
  const { desde, hasta } = req.body;
  if (!desde || !hasta) return res.status(400).json({ error: 'Faltan fechas' });

  const chessUser = process.env.CHESS_USER || 'aldana';
  const chessPass = process.env.CHESS_PASS;
  if (!chessPass) return res.status(500).json({ error: 'Credenciales Chess no configuradas (CHESS_PASS)' });

  try {
    // 1. Login
    const loginBody = querystring.stringify({ j_username: chessUser, j_password: chessPass });
    const loginRes = await httpsRequest({
      hostname: 'delpalacio.chesserp.com',
      path: '/AR459/static/auth/j_spring_security_check',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(loginBody),
        'Referer': 'https://delpalacio.chesserp.com/AR459/',
        'Origin': 'https://delpalacio.chesserp.com',
      }
    }, loginBody);

    // Extraer cookies de sesión
    const setCookies = loginRes.headers['set-cookie'] || [];
    const cookies = setCookies.map(c => c.split(';')[0]).join('; ');

    if (!cookies.includes('JSESSIONID')) {
      return res.status(401).json({ error: 'Login Chess fallido — verificar credenciales' });
    }

    // 2. Obtener datos bancarios
    const dataRes = await httpsRequest({
      hostname: 'delpalacio.chesserp.com',
      path: `/AR459/web/api/conciliacionBancaria/obtenerResumenCuenta?pdtdesde=${desde}&pdthasta=${hasta}&pidCtasBco=10`,
      method: 'GET',
      headers: {
        'Cookie': cookies,
        'Referer': 'https://delpalacio.chesserp.com/AR459/',
        'Accept': 'application/json',
      }
    });

    if (dataRes.status !== 200) {
      return res.status(502).json({ error: `Chess respondió ${dataRes.status}` });
    }

    let parsed;
    try { parsed = JSON.parse(dataRes.body); } catch(e) { return res.status(502).json({ error: 'Respuesta Chess inválida' }); }
    const movimientos = parsed.ttresubco || [];
    res.json({ ok: true, data: movimientos });

  } catch (err) {
    console.error('Chess sync error:', err);
    res.status(500).json({ error: 'Error al conectar con Chess ERP' });
  }
});

app.post('/api/chess/saldos', async (req, res) => {
  const chessUser = process.env.CHESS_USER || 'aldana';
  const chessPass = process.env.CHESS_PASS;
  if (!chessPass) return res.status(500).json({ error: 'Credenciales Chess no configuradas (CHESS_PASS)' });

  try {
    const loginBody = querystring.stringify({ j_username: chessUser, j_password: chessPass });
    const loginRes = await httpsRequest({
      hostname: 'delpalacio.chesserp.com',
      path: '/AR459/static/auth/j_spring_security_check',
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'Content-Length': Buffer.byteLength(loginBody),
        'Referer': 'https://delpalacio.chesserp.com/AR459/',
        'Origin': 'https://delpalacio.chesserp.com',
      }
    }, loginBody);

    const setCookies = loginRes.headers['set-cookie'] || [];
    const cookies = setCookies.map(c => c.split(';')[0]).join('; ');
    if (!cookies.includes('JSESSIONID')) return res.status(401).json({ error: 'Login Chess fallido' });

    const dataRes = await httpsRequest({
      hostname: 'delpalacio.chesserp.com',
      path: '/AR459/web/api/saldoTotalDeudores/exportarExcel?pcEmp=0&pcSucur=1,%202&piLineaCredito=1&pdFecsal=null&pcDocs=-1&plactual=true&plDet=true&plApertura=false',
      method: 'GET',
      headers: { 'Cookie': cookies, 'Referer': 'https://delpalacio.chesserp.com/AR459/', 'Accept': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,*/*' },
      binary: true
    });

    // Chess devuelve JSON con la ruta del archivo generado
    let filePath;
    try {
      const meta = JSON.parse(dataRes.body.toString('utf8'));
      if (!meta.pcfile) throw new Error('sin pcfile');
      filePath = meta.pcfile; // ej: /static/downloads/saldototalXXX.xlsx
    } catch(e) {
      return res.status(502).json({ error: `Chess respondió formato inesperado: ${dataRes.body.toString('utf8').slice(0,200)}` });
    }

    // Segunda request: descargar el Excel generado
    const fileRes = await httpsRequest({
      hostname: 'delpalacio.chesserp.com',
      path: '/AR459' + filePath,
      method: 'GET',
      headers: { 'Cookie': cookies, 'Referer': 'https://delpalacio.chesserp.com/AR459/' },
      binary: true
    });

    const fileLen = fileRes.body ? fileRes.body.length : 0;
    if (fileLen < 100) return res.status(502).json({ error: `No se pudo descargar el Excel generado (${fileLen} bytes)` });
    res.set('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.send(fileRes.body);
  } catch(err) {
    console.error('Chess saldos error:', err);
    res.status(500).json({ error: 'Error al conectar con Chess ERP' });
  }
});

// ── TAREAS ──

// Usuarios con acceso al módulo administracion
app.get('/api/usuarios/con-acceso/administracion', async (req, res) => {
  try {
    const r = await pool.query(`
      SELECT username, nombre FROM usuarios
      WHERE rol='admin' OR (modulos IS NOT NULL AND modulos->>'administracion' IS NOT NULL)
      ORDER BY nombre ASC
    `);
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

// Fechas como texto YYYY-MM-DD, siempre en hora argentina (el servidor corre en UTC)
function tareasHoy() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function tareasSumarDias(fecha, n) {
  const d = new Date(fecha + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
function tareasDiaSemana(fecha) { return new Date(fecha + 'T12:00:00Z').getUTCDay(); }
// Días hábiles (lun–sáb) salteados entre dos fechas, sin contar los extremos. Igual que workingDaysLate en tareas.html
function tareasDiasHabilesAtraso(desde, hasta) {
  let n = 0;
  for (let f = tareasSumarDias(desde, 1); f < hasta; f = tareasSumarDias(f, 1)) {
    if (tareasDiaSemana(f) !== 0) n++;
  }
  return n;
}
function tareasDiasAtraso(tarea, ultimaFecha, hoy) {
  if (tarea.tipo === 'diaria') {
    const base = ultimaFecha || tarea.fecha_inicio;
    return base && base < hoy ? tareasDiasHabilesAtraso(base, hoy) : 0;
  }
  if (!tarea.proxima_fecha || hoy <= tarea.proxima_fecha) return 0;
  return Math.round((new Date(hoy) - new Date(tarea.proxima_fecha)) / 86400000);
}
// Próximo vencimiento después de marcar hecha una tarea semanal o mensual
function tareasProximaFecha(tarea, hoy) {
  const prox = tarea.proxima_fecha;
  if (tarea.tipo === 'semanal') {
    const dia = tarea.dia_semana || tareasDiaSemana(prox || hoy);
    let f = tareasSumarDias(prox && prox > hoy ? prox : hoy, 1);
    while (tareasDiaSemana(f) !== dia) f = tareasSumarDias(f, 1);
    return f;
  }
  const dia = tarea.dia_del_mes || (prox ? parseInt(prox.slice(8, 10)) : null);
  if (!dia) return null;
  // Mes siguiente al que vencía; si venía muy atrasada, el mes actual
  let [y, m] = (prox || hoy).split('-').map(Number);
  if (++m > 12) { m = 1; y++; }
  const [hy, hm] = hoy.split('-').map(Number);
  if (y < hy || (y === hy && m < hm)) { y = hy; m = hm; }
  const ultimoDia = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${y}-${String(m).padStart(2,'0')}-${String(Math.min(dia, ultimoDia)).padStart(2,'0')}`;
}

// Todos (también los admin) ven solo sus tareas y las de "cualquiera".
// El admin solo tiene permiso extra para desmarcar lo que marcó otro.
async function tareasEsAdmin(username) {
  const r = await pool.query('SELECT rol FROM usuarios WHERE username=$1', [username]);
  return r.rows.length > 0 && r.rows[0].rol === 'admin';
}

// Categorías
app.get('/api/tareas/categorias', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM tareas_categorias ORDER BY nombre ASC');
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

app.post('/api/tareas/categorias', async (req, res) => {
  const { nombre, color } = req.body;
  if (!nombre) return res.status(400).json({ error: 'Falta nombre' });
  try {
    const r = await pool.query('INSERT INTO tareas_categorias (nombre, color) VALUES ($1,$2) RETURNING *', [nombre, color||'#1E6FD9']);
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

app.delete('/api/tareas/categorias/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM tareas_categorias WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

// Historial
app.get('/api/tareas/historial', async (req, res) => {
  const { usuario, desde, hasta } = req.query;
  if (!usuario) return res.status(400).json({ error: 'Falta usuario' });
  try {
    let where = ['h.persona=$1'];
    let params = [usuario];
    if (desde) { params.push(desde); where.push(`h.fecha >= $${params.length}`); }
    if (hasta) { params.push(hasta); where.push(`h.fecha <= $${params.length}`); }
    const whereClause = 'WHERE ' + where.join(' AND ');
    const r = await pool.query(`
      SELECT h.*, tc.nombre AS categoria_nombre, tc.color AS categoria_color
      FROM tareas_historial h
      LEFT JOIN tareas t ON t.id = h.tarea_id
      LEFT JOIN tareas_categorias tc ON tc.id = t.categoria_id
      ${whereClause}
      ORDER BY h.fecha DESC, h.hora DESC
      LIMIT 500
    `, params);
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

// DELETE historial completo
app.delete('/api/tareas/historial', async (req, res) => {
  try {
    await pool.query('DELETE FROM tareas_historial');
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

// Tareas atrasadas count
app.get('/api/tareas/atrasadas/count', async (req, res) => {
  const { usuario } = req.query;
  if (!usuario) return res.status(400).json({ error: 'Falta usuario' });
  try {
    const hoy = tareasHoy();
    // diarias: con al menos un día hábil salteado (la de hoy todavía no está atrasada)
    const diarias = await pool.query(`
      SELECT t.tipo, t.fecha_inicio, (SELECT MAX(h.fecha) FROM tareas_historial h WHERE h.tarea_id=t.id) AS ultimo_fecha
      FROM tareas t WHERE t.tipo='diaria' AND t.responsable IN ('cualquiera', $1)
    `, [usuario]);
    const diariasAtrasadas = diarias.rows.filter(t => tareasDiasAtraso(t, t.ultimo_fecha, hoy) > 0).length;
    // mensuales/semanales/unicas: proxima_fecha vencida o unica sin completar y vencida
    const otras = await pool.query(`
      SELECT COUNT(*) FROM tareas WHERE responsable IN ('cualquiera', $2) AND (
        (tipo='mensual' AND proxima_fecha < $1) OR
        (tipo='semanal' AND proxima_fecha < $1) OR
        (tipo='unica' AND proxima_fecha < $1 AND (completada IS NULL OR completada=false)))
    `, [hoy, usuario]);
    const count = diariasAtrasadas + parseInt(otras.rows[0].count);
    res.json({ count });
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

// GET tareas del usuario
app.get('/api/tareas', async (req, res) => {
  const { usuario } = req.query;
  if (!usuario) return res.status(400).json({ error: 'Falta usuario' });
  try {
    const hoy = tareasHoy();
    const tareas = await pool.query(`
      SELECT t.*,
        tc.nombre AS categoria_nombre,
        tc.color AS categoria_color,
        ult.fecha AS ultimo_fecha,
        ult.persona AS ultimo_persona,
        ult.hora AS ultimo_hora
      FROM tareas t
      LEFT JOIN tareas_categorias tc ON tc.id = t.categoria_id
      LEFT JOIN LATERAL (
        SELECT fecha, persona, hora FROM tareas_historial
        WHERE tarea_id = t.id
        ORDER BY fecha DESC, hora DESC
        LIMIT 1
      ) ult ON true
      WHERE t.responsable IN ('cualquiera', $1)
      ORDER BY
        CASE t.prioridad WHEN 'Alta' THEN 1 WHEN 'Media' THEN 2 ELSE 3 END,
        t.nombre ASC
    `, [usuario]);

    const subtareas = await pool.query(`
      SELECT s.*, COALESCE(e.completada, false) AS completada_hoy
      FROM tareas_subtareas s
      LEFT JOIN tareas_subtareas_estado e ON e.subtarea_id=s.id AND e.fecha=$1
      ORDER BY s.tarea_id, s.orden, s.id
    `, [hoy]);

    const subMap = {};
    subtareas.rows.forEach(s => {
      if (!subMap[s.tarea_id]) subMap[s.tarea_id] = [];
      subMap[s.tarea_id].push(s);
    });

    const result = tareas.rows.map(t => ({
      ...t,
      subtareas: subMap[t.id] || []
    }));

    res.json(result);
  } catch(e) { console.error(e); res.status(500).json({ error: 'Error' }); }
});

// POST crear tarea
app.post('/api/tareas', async (req, res) => {
  const { nombre, prioridad, tipo, fecha_inicio, dia_del_mes, dia_semana, proxima_fecha, responsable, categoria_id, descripcion } = req.body;
  if (!nombre) return res.status(400).json({ error: 'Falta nombre' });
  try {
    const r = await pool.query(`
      INSERT INTO tareas (nombre, prioridad, tipo, fecha_inicio, dia_del_mes, dia_semana, proxima_fecha, responsable, categoria_id, descripcion)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *
    `, [nombre, prioridad||'Media', tipo||'diaria', fecha_inicio||null, dia_del_mes||null, dia_semana||null, proxima_fecha||null, responsable||'cualquiera', categoria_id||null, descripcion||null]);
    res.json(r.rows[0]);
  } catch(e) { console.error('POST /api/tareas error:', e.message); res.status(500).json({ error: e.message }); }
});

// PUT actualizar tarea
app.put('/api/tareas/:id', async (req, res) => {
  const { nombre, prioridad, tipo, fecha_inicio, dia_del_mes, dia_semana, proxima_fecha, responsable, categoria_id, descripcion } = req.body;
  const { id } = req.params;
  try {
    const r = await pool.query(`
      UPDATE tareas SET nombre=$1, prioridad=$2, tipo=$3, fecha_inicio=$4, dia_del_mes=$5, dia_semana=$6, proxima_fecha=$7, responsable=$8, categoria_id=$9, descripcion=$10,
        completada = CASE WHEN tipo=$3 AND proxima_fecha IS NOT DISTINCT FROM $7 THEN completada ELSE false END
      WHERE id=$11 RETURNING *
    `, [nombre, prioridad||'Media', tipo||'diaria', fecha_inicio||null, dia_del_mes||null, dia_semana||null, proxima_fecha||null, responsable||'cualquiera', categoria_id||null, descripcion||null, id]);
    if (!r.rows.length) return res.status(404).json({ error: 'No encontrado' });
    res.json(r.rows[0]);
  } catch(e) { console.error('PUT /api/tareas error:', e.message); res.status(500).json({ error: e.message }); }
});

// DELETE tarea
app.delete('/api/tareas/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM tareas WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

// POST completar tarea
app.post('/api/tareas/:id/completar', async (req, res) => {
  const { persona } = req.body;
  const { id } = req.params;
  const hoy = tareasHoy();
  if (!persona) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const tr = await pool.query('SELECT * FROM tareas WHERE id=$1', [id]);
    if (!tr.rows.length) return res.status(404).json({ error: 'No encontrado' });
    const tarea = tr.rows[0];
    const hora = new Date().toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit', timeZone: 'America/Argentina/Buenos_Aires' });

    // Calcular a_tiempo y dias_atraso
    const ult = await pool.query('SELECT MAX(fecha) AS fecha FROM tareas_historial WHERE tarea_id=$1', [id]);
    const dias_atraso = tareasDiasAtraso(tarea, ult.rows[0].fecha, hoy);
    const a_tiempo = dias_atraso === 0;

    // Registrar en historial
    await pool.query(`
      INSERT INTO tareas_historial (tarea_id, nombre_tarea, fecha, hora, persona, tipo, responsable_tarea, a_tiempo, dias_atraso, proxima_anterior)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    `, [id, tarea.nombre, hoy, hora, persona, tarea.tipo, tarea.responsable, a_tiempo, dias_atraso, tarea.proxima_fecha]);

    // Avanzar proxima_fecha según tipo
    if (tarea.tipo === 'mensual' || tarea.tipo === 'semanal') {
      const nextFecha = tareasProximaFecha(tarea, hoy);
      if (nextFecha) await pool.query('UPDATE tareas SET proxima_fecha=$1 WHERE id=$2', [nextFecha, id]);
    } else if (tarea.tipo === 'unica') {
      await pool.query('UPDATE tareas SET completada=true WHERE id=$1', [id]);
    }

    // Resetear estados de subtareas (eliminar estado del ciclo actual)
    const subs = await pool.query('SELECT id FROM tareas_subtareas WHERE tarea_id=$1', [id]);
    for (const s of subs.rows) {
      await pool.query('DELETE FROM tareas_subtareas_estado WHERE subtarea_id=$1 AND fecha=$2', [s.id, hoy]);
    }

    res.json({ ok: true, a_tiempo, dias_atraso });
  } catch(e) { console.error(e); res.status(500).json({ error: 'Error' }); }
});

// DELETE deshacer: desmarca una tarea hecha hoy (quien la marcó o un admin) y le devuelve su vencimiento
app.delete('/api/tareas/:id/completar', async (req, res) => {
  const { usuario } = req.query;
  const { id } = req.params;
  if (!usuario) return res.status(400).json({ error: 'Falta usuario' });
  try {
    const tr = await pool.query('SELECT tipo FROM tareas WHERE id=$1', [id]);
    const hr = await pool.query('SELECT * FROM tareas_historial WHERE tarea_id=$1 ORDER BY id DESC LIMIT 1', [id]);
    const h = hr.rows[0];
    if (!tr.rows.length || !h || h.fecha !== tareasHoy()) return res.status(409).json({ error: 'Solo se puede desmarcar una tarea hecha hoy.' });
    if (h.persona !== usuario && !(await tareasEsAdmin(usuario))) return res.status(403).json({ error: 'Solo puede desmarcarla quien la hizo.' });
    const conFecha = h.tipo === 'mensual' || h.tipo === 'semanal';
    if (tr.rows[0].tipo !== h.tipo || (conFecha && !h.proxima_anterior)) return res.status(409).json({ error: 'Esta tarea no se puede desmarcar. Editá su vencimiento.' });
    if (conFecha) await pool.query('UPDATE tareas SET proxima_fecha=$1 WHERE id=$2', [h.proxima_anterior, id]);
    if (h.tipo === 'unica') await pool.query('UPDATE tareas SET completada=false WHERE id=$1', [id]);
    await pool.query('DELETE FROM tareas_historial WHERE id=$1', [h.id]);
    res.json({ ok: true });
  } catch(e) { console.error(e); res.status(500).json({ error: 'Error' }); }
});

// PUT estado subtarea
app.put('/api/tareas/subtareas/:subtarea_id/estado', async (req, res) => {
  const { fecha, completada } = req.body;
  const { subtarea_id } = req.params;
  if (!fecha) return res.status(400).json({ error: 'Falta fecha' });
  try {
    await pool.query(`
      INSERT INTO tareas_subtareas_estado (subtarea_id, fecha, completada) VALUES ($1,$2,$3)
      ON CONFLICT (subtarea_id, fecha) DO UPDATE SET completada=$3
    `, [subtarea_id, fecha, completada !== false]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: 'Error' }); }
});

// ── CUENTAS POR PAGAR ──
app.post('/api/cuentas-pagar/sync', async (req, res) => {
  const { filas, archivo, subido_por } = req.body;
  if (!filas || !Array.isArray(filas) || filas.length === 0) return res.status(400).json({ error: 'Sin datos' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM cuentas_pagar');
    for (const f of filas) {
      await client.query(
        `INSERT INTO cuentas_pagar (acreencia,razon_social,comprobante,fecha,cuotas,vence,total,pagado,saldo,vencido)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
        [f.acreencia||null, f.razonSocial, f.comprobante, f.fecha||null, f.cuotas||null, f.vence||null,
         f.total||0, f.pagado||0, f.saldo||0, f.vencido||false]
      );
    }
    await client.query(
      'INSERT INTO cuentas_pagar_sync (archivo, filas, subido_por) VALUES ($1,$2,$3)',
      [archivo||'desconocido', filas.length, subido_por||'sistema']
    );
    await client.query('COMMIT');
    res.json({ ok: true, filas: filas.length });
  } catch(e) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: e.message });
  } finally { client.release(); }
});

app.get('/api/cuentas-pagar', async (req, res) => {
  try {
    const [datos, sync] = await Promise.all([
      pool.query('SELECT * FROM cuentas_pagar ORDER BY razon_social, fecha'),
      pool.query('SELECT * FROM cuentas_pagar_sync ORDER BY created_at DESC LIMIT 1')
    ]);
    res.json({ filas: datos.rows, ultimaSync: sync.rows[0] || null });
  } catch(e) { res.status(500).json({ error: e.message }); }
});


// ── ASISTENCIA ──
app.get('/api/asistencia/empleados', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM asistencia_empleados WHERE activo=true ORDER BY nombre');
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/asistencia/empleados', async (req, res) => {
  const { nombre, legajo, sucursal, area } = req.body;
  if (!nombre) return res.status(400).json({ error: 'Nombre requerido' });
  try {
    const r = await pool.query(
      'INSERT INTO asistencia_empleados (nombre, legajo, sucursal, area) VALUES ($1,$2,$3,$4) RETURNING *',
      [nombre, legajo||null, sucursal||null, area||null]
    );
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/asistencia/empleados/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM asistencia_empleados WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/asistencia/no-laborables', async (req, res) => {
  try {
    const r = await pool.query('SELECT id, fecha::text, motivo FROM asistencia_no_laborables ORDER BY fecha');
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/asistencia/no-laborables', async (req, res) => {
  const { fecha, motivo } = req.body;
  if (!fecha || !motivo) return res.status(400).json({ error: 'Fecha y motivo requeridos' });
  try {
    const r = await pool.query(
      'INSERT INTO asistencia_no_laborables (fecha, motivo) VALUES ($1,$2) ON CONFLICT (fecha) DO UPDATE SET motivo=$2 RETURNING id, fecha::text, motivo',
      [fecha, motivo]
    );
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/asistencia/no-laborables/:id', async (req, res) => {
  try {
    await pool.query('DELETE FROM asistencia_no_laborables WHERE id=$1', [req.params.id]);
    res.json({ ok: true });
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/asistencia/registros', async (req, res) => {
  const { mes } = req.query;
  if (!mes) return res.status(400).json({ error: 'Mes requerido (YYYY-MM)' });
  try {
    const r = await pool.query(
      `SELECT id, empleado_id, fecha::text, tipo, hora_entrada::text, hora_salida::text, hs_trabajadas, observaciones, adjunto_url
       FROM asistencia_registros
       WHERE to_char(fecha,'YYYY-MM') = $1
       ORDER BY fecha`, [mes]
    );
    res.json(r.rows);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/asistencia/registros', async (req, res) => {
  const { empleado_id, fecha, tipo, hora_entrada, hora_salida, hs_trabajadas, observaciones } = req.body;
  if (!empleado_id || !fecha || !tipo) return res.status(400).json({ error: 'Datos incompletos' });
  try {
    const r = await pool.query(
      `INSERT INTO asistencia_registros (empleado_id, fecha, tipo, hora_entrada, hora_salida, hs_trabajadas, observaciones)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (empleado_id, fecha) DO UPDATE SET tipo=$3, hora_entrada=$4, hora_salida=$5, hs_trabajadas=$6, observaciones=$7
       RETURNING *`,
      [empleado_id, fecha, tipo, hora_entrada||null, hora_salida||null, hs_trabajadas||null, observaciones||null]
    );
    res.json(r.rows[0]);
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.post('/api/asistencia/importar', upload.single('archivo'), async (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'No se recibió archivo' });
  try {
    const wb = XLSX.read(req.file.buffer, { type: 'buffer', cellDates: true });
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
    if (!rows.length) return res.status(400).json({ error: 'Archivo vacío' });

    const colMap = detectarColumnas(rows[0]);
    if (!colMap.nombre) return res.status(400).json({ error: 'No se pudo detectar la columna de nombre/empleado' });
    if (!colMap.fecha) return res.status(400).json({ error: 'No se pudo detectar la columna de fecha' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let regCount = 0, empNuevos = 0;

      const empCache = {};
      const existing = await client.query('SELECT id, nombre, legajo FROM asistencia_empleados WHERE activo=true');
      existing.rows.forEach(e => {
        empCache[e.nombre.toLowerCase().trim()] = e.id;
        if (e.legajo) empCache['leg_'+e.legajo.trim()] = e.id;
      });

      for (const row of rows) {
        const nombre = String(row[colMap.nombre] || '').trim();
        if (!nombre) continue;

        let empId = empCache[nombre.toLowerCase()];
        const legajo = colMap.legajo ? String(row[colMap.legajo] || '').trim() : '';
        if (!empId && legajo) empId = empCache['leg_'+legajo];

        if (!empId) {
          const sucursal = colMap.sucursal ? String(row[colMap.sucursal] || '').trim() : null;
          const area = colMap.area ? String(row[colMap.area] || '').trim() : null;
          const ins = await client.query(
            'INSERT INTO asistencia_empleados (nombre, legajo, sucursal, area) VALUES ($1,$2,$3,$4) RETURNING id',
            [nombre, legajo||null, sucursal, area]
          );
          empId = ins.rows[0].id;
          empCache[nombre.toLowerCase()] = empId;
          if (legajo) empCache['leg_'+legajo] = empId;
          empNuevos++;
        }

        let fecha = row[colMap.fecha];
        if (fecha instanceof Date) {
          fecha = fecha.toISOString().slice(0,10);
        } else {
          fecha = String(fecha).trim();
          const parts = fecha.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
          if (parts) {
            const y = parts[3].length === 2 ? '20'+parts[3] : parts[3];
            fecha = `${y}-${parts[2].padStart(2,'0')}-${parts[1].padStart(2,'0')}`;
          }
        }
        if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) continue;

        let horaEnt = colMap.entrada ? parseHora(row[colMap.entrada]) : null;
        let horaSal = colMap.salida ? parseHora(row[colMap.salida]) : null;
        let hsTrab = null;
        if (horaEnt && horaSal) {
          const [h1,m1] = horaEnt.split(':').map(Number);
          const [h2,m2] = horaSal.split(':').map(Number);
          let mins = (h2*60+m2)-(h1*60+m1);
          if (mins < 0) mins += 24*60;
          hsTrab = +(mins/60).toFixed(1);
        }
        if (colMap.horas && !hsTrab) {
          const v = parseFloat(row[colMap.horas]);
          if (!isNaN(v)) hsTrab = v;
        }

        let tipo = 'presente';
        if (colMap.novedad) {
          const nov = String(row[colMap.novedad] || '').toLowerCase().trim();
          if (nov.includes('vacaci')) tipo = 'vacaciones';
          else if (nov.includes('justificad') && !nov.includes('injustificad') && !nov.includes('no justificad')) tipo = 'falta_justificada';
          else if (nov.includes('injustificad') || nov.includes('no justificad')) tipo = 'falta_injustificada';
          else if (nov.includes('feriado')) tipo = 'feriado';
          else if (nov.includes('ausente') || nov.includes('falta') || nov.includes('inasist')) tipo = 'falta_injustificada';
        }
        if (tipo === 'presente' && !horaEnt && !horaSal && !hsTrab && colMap.novedad) {
          const nov = String(row[colMap.novedad] || '').toLowerCase().trim();
          if (nov === '' || nov === 'presente' || nov === 'normal') tipo = 'presente';
        }

        await client.query(
          `INSERT INTO asistencia_registros (empleado_id, fecha, tipo, hora_entrada, hora_salida, hs_trabajadas)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (empleado_id, fecha) DO UPDATE SET tipo=$3, hora_entrada=$4, hora_salida=$5, hs_trabajadas=$6`,
          [empId, fecha, tipo, horaEnt, horaSal, hsTrab]
        );
        regCount++;
      }

      await client.query('COMMIT');
      res.json({ registros: regCount, empleados_nuevos: empNuevos });
    } catch(e) {
      await client.query('ROLLBACK');
      throw e;
    } finally { client.release(); }
  } catch(e) { res.status(500).json({ error: e.message }); }
});

function detectarColumnas(sample) {
  const map = {};
  const keys = Object.keys(sample);
  for (const k of keys) {
    const kl = k.toLowerCase().trim();
    if (!map.nombre && (kl.includes('nombre') || kl.includes('empleado') || kl.includes('apellido') || kl === 'name')) map.nombre = k;
    if (!map.fecha && (kl.includes('fecha') || kl === 'date' || kl === 'dia')) map.fecha = k;
    if (!map.entrada && (kl.includes('entrada') || kl.includes('ingreso') || kl.includes('checkin') || kl.includes('check in') || kl.includes('hora_entrada'))) map.entrada = k;
    if (!map.salida && (kl.includes('salida') || kl.includes('egreso') || kl.includes('checkout') || kl.includes('check out') || kl.includes('hora_salida'))) map.salida = k;
    if (!map.legajo && (kl.includes('legajo') || kl === 'leg' || kl === 'id' || kl.includes('nro'))) map.legajo = k;
    if (!map.sucursal && (kl.includes('sucursal') || kl.includes('sede') || kl.includes('local'))) map.sucursal = k;
    if (!map.area && (kl.includes('area') || kl.includes('área') || kl.includes('sector') || kl.includes('depto') || kl.includes('departamento'))) map.area = k;
    if (!map.novedad && (kl.includes('novedad') || kl.includes('tipo') || kl.includes('estado') || kl.includes('motivo') || kl.includes('concepto'))) map.novedad = k;
    if (!map.horas && (kl.includes('horas') || kl.includes('hs') || kl.includes('hours'))) map.horas = k;
  }
  return map;
}

function parseHora(val) {
  if (!val) return null;
  if (val instanceof Date) return val.toTimeString().slice(0,5);
  const s = String(val).trim();
  const m = s.match(/^(\d{1,2}):(\d{2})/);
  if (m) return m[1].padStart(2,'0') + ':' + m[2];
  const num = parseFloat(s);
  if (!isNaN(num) && num >= 0 && num < 1) {
    const totalMins = Math.round(num * 24 * 60);
    return String(Math.floor(totalMins/60)).padStart(2,'0') + ':' + String(totalMins%60).padStart(2,'0');
  }
  return null;
}

// ── SYNC FICHA YA ──
const FICHAYA_URL = process.env.FICHAYA_URL || 'https://control-asistencia.up.railway.app';
const FICHAYA_USER = process.env.FICHAYA_USER || 'reportes';
const FICHAYA_PASS = process.env.FICHAYA_PASS || 'reporte123';
const FICHAYA_ADMIN_USER = process.env.FICHAYA_ADMIN_USER || 'admin';
const FICHAYA_ADMIN_PASS = process.env.FICHAYA_ADMIN_PASS || 'Admin1234!';

function extractCookies(res) {
  const raw = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  const map = {};
  raw.forEach(c => { const pair = c.split(';')[0].trim(); const eq = pair.indexOf('='); if (eq > 0) map[pair.substring(0,eq)] = pair; });
  return map;
}

function mergeCookies(...maps) {
  const merged = {};
  maps.forEach(m => Object.assign(merged, m));
  return Object.values(merged).join('; ');
}

async function fichaYaLogin(user, pass) {
  const u = user || FICHAYA_USER;
  const p = pass || FICHAYA_PASS;
  console.log(`[FichaYa] Iniciando login (${u})...`);
  const loginPageRes = await fetch(FICHAYA_URL + '/login');
  const loginHtml = await loginPageRes.text();
  const csrfMatch = loginHtml.match(/name="csrf_token"\s+value="([^"]+)"/);
  if (!csrfMatch) throw new Error('No se pudo obtener CSRF token de Ficha Ya');
  const cookies1 = extractCookies(loginPageRes);
  console.log('[FichaYa] GET /login cookies:', Object.keys(cookies1));

  const body = new URLSearchParams({ csrf_token: csrfMatch[1], username: u, password: p });
  const loginRes = await fetch(FICHAYA_URL + '/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'Cookie': mergeCookies(cookies1),
      'Referer': FICHAYA_URL + '/login',
      'Origin': FICHAYA_URL
    },
    body: body.toString(),
    redirect: 'manual'
  });
  const cookies2 = extractCookies(loginRes);
  console.log('[FichaYa] POST /login status:', loginRes.status, 'location:', loginRes.headers.get('location'), 'cookies:', Object.keys(cookies2));

  const location = loginRes.headers.get('location');
  let cookies3 = {};
  if (location) {
    const redirectUrl = location.startsWith('http') ? location : FICHAYA_URL + location;
    console.log('[FichaYa] Siguiendo redirect a:', redirectUrl);
    const redirectRes = await fetch(redirectUrl, {
      headers: { 'Cookie': mergeCookies(cookies1, cookies2) },
      redirect: 'manual'
    });
    cookies3 = extractCookies(redirectRes);
    console.log('[FichaYa] Redirect status:', redirectRes.status, 'cookies:', Object.keys(cookies3));
  }

  const finalCookies = mergeCookies(cookies1, cookies2, cookies3);
  console.log('[FichaYa] Cookies finales:', finalCookies.substring(0, 80) + '...');
  return finalCookies;
}

async function fichaYaDownload(sessionCookie, desde, hasta) {
  const xlsxUrl = `${FICHAYA_URL}/asistencias/?export=xlsx&fecha_desde=${desde}&fecha_hasta=${hasta}`;
  console.log('[FichaYa] Descargando:', xlsxUrl);
  const xlsxRes = await fetch(xlsxUrl, { headers: { 'Cookie': sessionCookie }, redirect: 'follow' });
  const contentType = xlsxRes.headers.get('content-type') || '';
  if (!xlsxRes.ok) throw new Error('Error al descargar Excel de Ficha Ya: ' + xlsxRes.status);
  const buf = Buffer.from(await xlsxRes.arrayBuffer());
  if (contentType.includes('text/html')) {
    const html = buf.toString('utf-8').substring(0, 300);
    if (html.includes('login') || html.includes('Login')) throw new Error('Sesión de Ficha Ya expirada o credenciales incorrectas');
    throw new Error('Ficha Ya devolvió HTML en vez de Excel');
  }
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  let rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
  const firstKeys = Object.keys(rows[0] || {});
  if (firstKeys.some(k => k.startsWith('__EMPTY'))) {
    const headerRow = rows[0];
    const realHeaders = {};
    firstKeys.forEach(k => { if (String(headerRow[k]).trim()) realHeaders[k] = String(headerRow[k]).trim(); });
    rows = rows.slice(1).map(r => {
      const mapped = {};
      firstKeys.forEach(k => { if (realHeaders[k]) mapped[realHeaders[k]] = r[k]; });
      return mapped;
    });
  }
  return rows;
}

function fichaYaNombre(row) {
  const apellido = String(row['Apellido'] || '').trim();
  const nombreRaw = String(row['Nombre'] || '').trim();
  return (apellido && nombreRaw) ? `${apellido}, ${nombreRaw}` : (nombreRaw || apellido || String(row['Empleado'] || '').trim());
}

async function fichaYaDownloadJustificaciones(sessionCookie, desde, hasta) {
  const url = `${FICHAYA_URL}/justificaciones/?export=xlsx&fecha_desde=${desde}&fecha_hasta=${hasta}`;
  console.log('[FichaYa] Descargando justificaciones:', url);
  const res = await fetch(url, { headers: { 'Cookie': sessionCookie }, redirect: 'follow' });
  const ct = res.headers.get('content-type') || '';
  if (!res.ok) throw new Error('Error al descargar justificaciones: ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  if (ct.includes('text/html')) return [];
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  let rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
  const firstKeys = Object.keys(rows[0] || {});
  if (firstKeys.some(k => k.startsWith('__EMPTY'))) {
    const headerRow = rows[0];
    const realHeaders = {};
    firstKeys.forEach(k => { if (String(headerRow[k]).trim()) realHeaders[k] = String(headerRow[k]).trim(); });
    rows = rows.slice(1).map(r => {
      const mapped = {};
      firstKeys.forEach(k => { if (realHeaders[k]) mapped[realHeaders[k]] = r[k]; });
      return mapped;
    });
  }
  return rows;
}

async function fichaYaDownloadVacaciones(sessionCookie) {
  const url = `${FICHAYA_URL}/vacaciones/?export=xlsx`;
  console.log('[FichaYa] Descargando vacaciones...');
  const res = await fetch(url, { headers: { 'Cookie': sessionCookie }, redirect: 'follow' });
  if (!res.ok || res.status === 403) return [];
  const ct = res.headers.get('content-type') || '';
  const buf = Buffer.from(await res.arrayBuffer());
  if (ct.includes('text/html')) return [];
  const wb = XLSX.read(buf, { type: 'buffer', cellDates: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  let rows = XLSX.utils.sheet_to_json(ws, { defval: '' });
  const firstKeys = Object.keys(rows[0] || {});
  if (firstKeys.some(k => k.startsWith('__EMPTY'))) {
    const headerRow = rows[0];
    const realHeaders = {};
    firstKeys.forEach(k => { if (String(headerRow[k]).trim()) realHeaders[k] = String(headerRow[k]).trim(); });
    rows = rows.slice(1).map(r => {
      const mapped = {};
      firstKeys.forEach(k => { if (realHeaders[k]) mapped[realHeaders[k]] = r[k]; });
      return mapped;
    });
  }
  return rows;
}

async function syncFichaYaMes(mes) {
  const [y, m] = mes.split('-').map(Number);
  const desde = `${y}-${String(m).padStart(2,'0')}-01`;
  const hasta = `${y}-${String(m).padStart(2,'0')}-${new Date(y, m, 0).getDate()}`;

  const sessionCookie = await fichaYaLogin();

    // 1) Download wide range (last 6 months) to discover all active employees
    const prevMonth = new Date(y, m - 2, 1);
    const empDesde = `${prevMonth.getFullYear()}-${String(prevMonth.getMonth()+1).padStart(2,'0')}-01`;
    console.log('[FichaYa] Descargando empleados desde', empDesde, 'hasta', hasta);
    const allRows = await fichaYaDownload(sessionCookie, empDesde, hasta);

    // 2) Download month-specific records
    const mesRows = await fichaYaDownload(sessionCookie, desde, hasta);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let regCount = 0, empNuevos = 0;

      const empCache = {};
      const existing = await client.query('SELECT id, nombre, legajo FROM asistencia_empleados');
      existing.rows.forEach(e => { empCache[e.nombre.toLowerCase().trim()] = e.id; });

      // Register employees found in the discovery range, mark as active
      const seen = new Set();
      for (const row of allRows) {
        const nombre = fichaYaNombre(row);
        if (!nombre || seen.has(nombre.toLowerCase())) continue;
        seen.add(nombre.toLowerCase());
        const sucursal = String(row['Sucursal Nombre'] || row['Sucursal'] || '').trim() || null;
        const area = String(row['Sector Nombre'] || row['Sector'] || '').trim() || null;
        if (!empCache[nombre.toLowerCase()]) {
          const ins = await client.query(
            'INSERT INTO asistencia_empleados (nombre, sucursal, area, activo) VALUES ($1,$2,$3,true) RETURNING id',
            [nombre, sucursal, area]
          );
          empCache[nombre.toLowerCase()] = ins.rows[0].id;
          empNuevos++;
        } else {
          await client.query('UPDATE asistencia_empleados SET sucursal=COALESCE($2,sucursal), area=COALESCE($3,area), activo=true WHERE id=$1', [empCache[nombre.toLowerCase()], sucursal, area]);
        }
      }

      // Mark employees NOT found in the discovery range as inactive
      const activeIds = [...seen].map(n => empCache[n]).filter(Boolean);
      if (activeIds.length) {
        await client.query('UPDATE asistencia_empleados SET activo=false WHERE id != ALL($1::int[]) AND activo=true', [activeIds]);
      }

      // Group month records by employee+date to consolidate split shifts
      const dayMap = {};
      for (const row of mesRows) {
        const nombre = fichaYaNombre(row);
        if (!nombre) continue;
        const sucursal = String(row['Sucursal Nombre'] || row['Sucursal'] || '').trim() || null;
        const area = String(row['Sector Nombre'] || row['Sector'] || '').trim() || null;

        let empId = empCache[nombre.toLowerCase()];
        if (!empId) {
          const ins = await client.query(
            'INSERT INTO asistencia_empleados (nombre, sucursal, area) VALUES ($1,$2,$3) RETURNING id',
            [nombre, sucursal, area]
          );
          empId = ins.rows[0].id;
          empCache[nombre.toLowerCase()] = empId;
          empNuevos++;
        }

        let fecha = row['Fecha'];
        if (fecha instanceof Date) {
          fecha = fecha.toISOString().slice(0, 10);
        } else {
          fecha = String(fecha).trim();
          if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) {
            const parts = fecha.match(/(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})/);
            if (parts) {
              const yr = parts[3].length === 2 ? '20' + parts[3] : parts[3];
              fecha = `${yr}-${parts[2].padStart(2, '0')}-${parts[1].padStart(2, '0')}`;
            } else continue;
          }
        }

        const horaEnt = parseHora(row['Hora Entrada'] || row['Entrada']);
        const horaSal = parseHora(row['Hora Salida'] || row['Salida']);
        const estado = String(row['Estado'] || '').toLowerCase().trim();

        const key = empId + '_' + fecha;
        if (!dayMap[key]) dayMap[key] = { empId, fecha, turnos: [], estados: [] };
        dayMap[key].turnos.push({ entrada: horaEnt, salida: horaSal });
        dayMap[key].estados.push(estado);
      }

      for (const rec of Object.values(dayMap)) {
        const turnos = rec.turnos.sort((a, b) => (a.entrada || '').localeCompare(b.entrada || ''));
        const primeraEnt = turnos.find(t => t.entrada)?.entrada || null;
        const ultimaSal = [...turnos].reverse().find(t => t.salida)?.salida || null;

        let hsTrab = 0;
        const detalle = [];
        for (const t of turnos) {
          detalle.push(`${t.entrada || '?'}-${t.salida || '?'}`);
          if (t.entrada && t.salida) {
            const [h1, m1] = t.entrada.split(':').map(Number);
            const [h2, m2] = t.salida.split(':').map(Number);
            let mins = (h2 * 60 + m2) - (h1 * 60 + m1);
            if (mins < 0) mins += 24 * 60;
            hsTrab += mins / 60;
          }
        }
        hsTrab = hsTrab ? +hsTrab.toFixed(1) : null;

        // Determine day status: if any turn has a valid clock-in, it's presente
        const tieneFilchaje = turnos.some(t => t.entrada || t.salida);
        const estados = rec.estados;
        let tipo = 'presente';
        if (estados.some(e => e.includes('vacaci'))) tipo = 'vacaciones';
        else if (estados.some(e => e.includes('justificad'))) tipo = 'falta_justificada';
        else if (tieneFilchaje) tipo = 'presente';
        else if (estados.includes('ausente')) tipo = 'falta_injustificada';
        else tipo = 'presente';

        const obs = turnos.length > 1 ? detalle.join(' / ') : null;

        await client.query(
          `INSERT INTO asistencia_registros (empleado_id, fecha, tipo, hora_entrada, hora_salida, hs_trabajadas, observaciones)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT (empleado_id, fecha) DO UPDATE SET tipo=$3, hora_entrada=$4, hora_salida=$5, hs_trabajadas=$6, observaciones=COALESCE($7, asistencia_registros.observaciones)`,
          [rec.empId, rec.fecha, tipo, primeraEnt, ultimaSal, hsTrab, obs]
        );
        regCount++;
      }

      // ── Sync justificaciones ──
      let justCount = 0;
      try {
        const justRows = await fichaYaDownloadJustificaciones(sessionCookie, desde, hasta);
        console.log(`[FichaYa] Justificaciones descargadas: ${justRows.length}`);

        // Scrape HTML to get adjunto URLs per justification ID
        const adjuntoMap = {};
        try {
          const pageRes = await fetch(FICHAYA_URL + '/justificaciones/', { headers: { 'Cookie': sessionCookie }, redirect: 'follow' });
          const pageHtml = await pageRes.text();
          const trBlocks = pageHtml.match(/<tr>[\s\S]*?<\/tr>/g) || [];
          for (const tr of trBlocks) {
            const editMatch = tr.match(/href="\/justificaciones\/editar\/(\d+)"/);
            const adjLinks = tr.match(/href="(\/media\/legajos\/adjunto\/\d+)"/g) || [];
            if (editMatch && adjLinks.length) {
              adjuntoMap[editMatch[1]] = adjLinks.map(l => l.match(/href="([^"]+)"/)[1]);
            }
          }
          console.log(`[FichaYa] Adjuntos mapeados: ${Object.keys(adjuntoMap).length} justificaciones con archivos`);
        } catch (scrapeErr) {
          console.error('[FichaYa] Error scrapeando adjuntos:', scrapeErr.message);
        }

        for (const row of justRows) {
          const estado = String(row['Estado'] || '').toLowerCase().trim();
          if (estado === 'rechazada') continue;

          const nombre = fichaYaNombre(row);
          if (!nombre) continue;
          const empId = empCache[nombre.toLowerCase()];
          if (!empId) continue;

          let fDesde = row['Fecha Desde'];
          let fHasta = row['Fecha Hasta'];
          if (fDesde instanceof Date) fDesde = fDesde.toISOString().slice(0, 10);
          else fDesde = String(fDesde).trim().slice(0, 10);
          if (fHasta instanceof Date) fHasta = fHasta.toISOString().slice(0, 10);
          else fHasta = String(fHasta).trim().slice(0, 10);

          if (!fDesde || !/^\d{4}-\d{2}-\d{2}$/.test(fDesde)) continue;
          if (!fHasta || !/^\d{4}-\d{2}-\d{2}$/.test(fHasta)) fHasta = fDesde;

          const motivo = String(row['Motivo'] || '').trim();
          const obsJustif = motivo + (estado === 'pendiente' ? ' (pendiente aprobación)' : '');
          const justId = String(row['ID'] || '');
          const adjuntos = adjuntoMap[justId] || [];
          const adjuntoUrl = adjuntos.length ? adjuntos[0] : null;

          const dStart = new Date(fDesde);
          const dEnd = new Date(fHasta);
          for (let dt = new Date(dStart); dt <= dEnd; dt.setDate(dt.getDate() + 1)) {
            const fechaStr = dt.toISOString().slice(0, 10);
            if (fechaStr < desde || fechaStr > hasta) continue;

            await client.query(
              `INSERT INTO asistencia_registros (empleado_id, fecha, tipo, hora_entrada, hora_salida, hs_trabajadas, observaciones, adjunto_url)
               VALUES ($1,$2,'falta_justificada',NULL,NULL,NULL,$3,$4)
               ON CONFLICT (empleado_id, fecha) DO UPDATE SET tipo='falta_justificada', observaciones=$3, adjunto_url=COALESCE($4, asistencia_registros.adjunto_url)`,
              [empId, fechaStr, obsJustif, adjuntoUrl]
            );
            justCount++;
          }
        }
      } catch (justErr) {
        console.error('[FichaYa] Error al sincronizar justificaciones:', justErr.message);
      }

      // ── Sync vacaciones (usa admin porque reportes no tiene acceso) ──
      let vacCount = 0;
      try {
        const adminCookie = await fichaYaLogin(FICHAYA_ADMIN_USER, FICHAYA_ADMIN_PASS);
        const vacRows = await fichaYaDownloadVacaciones(adminCookie);
        console.log(`[FichaYa] Vacaciones descargadas: ${vacRows.length}`);
        for (const row of vacRows) {
          const estado = String(row['Estado'] || '').toLowerCase().trim();
          if (estado === 'rechazado') continue;

          const nombre = fichaYaNombre(row);
          if (!nombre) continue;
          const empId = empCache[nombre.toLowerCase()];
          if (!empId) continue;

          let fDesde = row['Fecha Desde'];
          let fHasta = row['Fecha Hasta'];
          if (fDesde instanceof Date) fDesde = fDesde.toISOString().slice(0, 10);
          else fDesde = String(fDesde).trim().slice(0, 10);
          if (fHasta instanceof Date) fHasta = fHasta.toISOString().slice(0, 10);
          else fHasta = String(fHasta).trim().slice(0, 10);
          if (!fDesde || !/^\d{4}-\d{2}-\d{2}$/.test(fDesde)) continue;
          if (!fHasta || !/^\d{4}-\d{2}-\d{2}$/.test(fHasta)) fHasta = fDesde;

          const obs = estado === 'pendiente' ? 'Vacaciones (pendiente aprobación)' : 'Vacaciones';

          const dStart = new Date(fDesde);
          const dEnd = new Date(fHasta);
          for (let dt = new Date(dStart); dt <= dEnd; dt.setDate(dt.getDate() + 1)) {
            const fechaStr = dt.toISOString().slice(0, 10);
            if (fechaStr < desde || fechaStr > hasta) continue;
            if (dt.getDay() === 0) continue;

            await client.query(
              `INSERT INTO asistencia_registros (empleado_id, fecha, tipo, hora_entrada, hora_salida, hs_trabajadas, observaciones)
               VALUES ($1,$2,'vacaciones',NULL,NULL,NULL,$3)
               ON CONFLICT (empleado_id, fecha) DO UPDATE SET tipo='vacaciones', observaciones=$3`,
              [empId, fechaStr, obs]
            );
            vacCount++;
          }
        }
      } catch (vacErr) {
        console.error('[FichaYa] Error al sincronizar vacaciones:', vacErr.message);
      }

      await client.query('COMMIT');
      return { registros: regCount, empleados_nuevos: empNuevos, justificaciones: justCount, vacaciones: vacCount };
    } catch (e) {
      await client.query('ROLLBACK');
      throw e;
    } finally { client.release(); }
}

app.post('/api/asistencia/sync-fichaya', async (req, res) => {
  const { mes } = req.body;
  if (!mes) return res.status(400).json({ error: 'Mes requerido (YYYY-MM)' });
  try {
    const result = await syncFichaYaMes(mes);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/asistencia/exportar', async (req, res) => {
  const { sector, sucursal, desde, hasta } = req.query;
  if (!desde || !hasta) return res.status(400).json({ error: 'Faltan parámetros: desde, hasta' });
  if (!sector && !sucursal) return res.status(400).json({ error: 'Falta sector o sucursal' });
  try {
    let empQuery = 'SELECT * FROM asistencia_empleados WHERE activo=true';
    const params = [];
    if (sector) { params.push(sector); empQuery += ` AND area=$${params.length}`; }
    if (sucursal) { params.push(sucursal); empQuery += ` AND sucursal=$${params.length}`; }
    empQuery += ' ORDER BY nombre';
    const emps = await pool.query(empQuery, params);
    if (!emps.rows.length) return res.status(404).json({ error: 'No hay empleados con ese filtro' });

    const regs = await pool.query(
      `SELECT empleado_id, fecha::text, tipo, hora_entrada::text, hora_salida::text, hs_trabajadas, observaciones
       FROM asistencia_registros WHERE fecha >= $1 AND fecha <= $2 ORDER BY fecha`, [desde, hasta]
    );
    const regMap = {};
    regs.rows.forEach(r => { regMap[r.empleado_id + '_' + r.fecha] = r; });

    const nls = await pool.query('SELECT fecha::text, motivo FROM asistencia_no_laborables');
    const nlSet = new Set(nls.rows.map(d => d.fecha));

    const d0 = new Date(desde + 'T12:00:00');
    const d1 = new Date(hasta + 'T12:00:00');
    const dias = [];
    for (let d = new Date(d0); d <= d1; d.setDate(d.getDate() + 1)) {
      dias.push({ fecha: d.toISOString().slice(0, 10), dow: d.getDay() });
    }
    const diasHabiles = dias.filter(d => d.dow !== 0 && !nlSet.has(d.fecha)).length;
    const hoyStr = new Date().toISOString().slice(0, 10);
    const dowNames = ['Domingo','Lunes','Martes','Miércoles','Jueves','Viernes','Sábado'];
    const filterLabel = [sucursal, sector].filter(Boolean).join(' — ');

    const colors = {
      blue: { bg: '0D4FA0', fg: 'FFFFFF' },
      headerBg: 'E8ECF1',
      green: { bg: 'D4F2E8', fg: '075C41' },
      yellow: { bg: 'FEF3C7', fg: 'B45309' },
      red: { bg: 'FEE2E2', fg: 'DC2626' },
      vacBlue: { bg: 'DCE9FA', fg: '1E6FD9' },
      orange: { bg: 'FFF3E0', fg: 'E65100' },
      weekend: { bg: 'F2F1EE', fg: '9896A0' },
      feriado: { bg: 'EDE5FA', fg: '6B3FC8' },
      border: 'DDDBD6',
      totBg: 'F5F5F3'
    };
    const thinBorder = { style: 'thin', color: { argb: colors.border } };
    const allBorders = { top: thinBorder, bottom: thinBorder, left: thinBorder, right: thinBorder };

    const wb = new ExcelJS.Workbook();
    wb.creator = 'Distribuidora del Palacio S.A.';

    // ── HOJA RESUMEN ──
    const wsR = wb.addWorksheet('Resumen');
    wsR.columns = [
      { width: 28 }, { width: 10 }, { width: 16 }, { width: 16 },
      { width: 12 }, { width: 12 }, { width: 12 }, { width: 12 }, { width: 14 },
      { width: 12 }, { width: 14 }
    ];

    const titleRow = wsR.addRow([`Reporte de Asistencia — ${filterLabel}`]);
    titleRow.font = { bold: true, size: 14, color: { argb: colors.blue.bg } };
    wsR.mergeCells('A1:K1');
    const periodoRow = wsR.addRow([`Período: ${desde.split('-').reverse().join('/')} al ${hasta.split('-').reverse().join('/')}  ·  Días hábiles: ${diasHabiles}`]);
    periodoRow.font = { size: 10, color: { argb: '6B6876' } };
    wsR.mergeCells('A2:K2');
    wsR.addRow([]);

    const headerCols = ['Empleado','Legajo','Sector','Sucursal','Presentes','Vacaciones','F. Justif.','F. Injustif.','Fichaje Incompl.','Hs Totales','% Asistencia'];
    const hRow = wsR.addRow(headerCols);
    hRow.eachCell(c => {
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.blue.bg } };
      c.font = { bold: true, size: 10, color: { argb: 'FFFFFF' } };
      c.alignment = { horizontal: 'center', vertical: 'middle' };
      c.border = allBorders;
    });
    hRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };
    hRow.height = 22;

    const empStats = [];
    emps.rows.forEach(emp => {
      let pr=0, va=0, fj=0, fi=0, hs=0, inc=0;
      dias.forEach(d => {
        if (d.dow === 0 || nlSet.has(d.fecha)) return;
        const reg = regMap[emp.id + '_' + d.fecha];
        if (reg) {
          const tieneEnt = reg.hora_entrada && reg.hora_entrada !== '00:00:00';
          const tieneSal = reg.hora_salida && reg.hora_salida !== '00:00:00';
          if (reg.tipo === 'presente') {
            const turnoInc = reg.observaciones && reg.observaciones.includes('?');
            if ((tieneEnt && !tieneSal) || (!tieneEnt && tieneSal) || turnoInc) inc++;
            else pr++;
          }
          else if (reg.tipo === 'vacaciones') va++;
          else if (reg.tipo === 'falta_justificada') fj++;
          else if (reg.tipo === 'falta_injustificada') fi++;
          if (reg.hs_trabajadas) hs += parseFloat(reg.hs_trabajadas);
        } else if (d.fecha < hoyStr) { fi++; }
      });
      const pct = diasHabiles > 0 ? Math.round((pr + va + fj) / diasHabiles * 100) : 0;
      empStats.push({ emp, pr, va, fj, fi, inc, hs: parseFloat(hs.toFixed(1)), pct });

      const row = wsR.addRow([emp.nombre, emp.legajo || '', emp.area || '', emp.sucursal || '', pr, va, fj, fi, inc, parseFloat(hs.toFixed(1)), pct / 100]);
      row.eachCell(c => { c.border = allBorders; c.alignment = { vertical: 'middle' }; });
      row.getCell(1).font = { bold: true, size: 10 };
      row.getCell(5).font = { color: { argb: colors.green.fg } };
      row.getCell(5).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.green.bg } };
      row.getCell(6).font = { color: { argb: colors.vacBlue.fg } };
      row.getCell(6).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.vacBlue.bg } };
      row.getCell(7).font = { color: { argb: colors.yellow.fg } };
      row.getCell(7).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.yellow.bg } };
      row.getCell(8).font = { color: { argb: colors.red.fg } };
      row.getCell(8).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.red.bg } };
      row.getCell(9).font = { color: { argb: colors.orange.fg } };
      if (inc > 0) row.getCell(9).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.orange.bg } };
      for (let i = 5; i <= 11; i++) row.getCell(i).alignment = { horizontal: 'center', vertical: 'middle' };
      row.getCell(11).numFmt = '0%';
    });

    const totals = empStats.reduce((a, s) => ({ pr:a.pr+s.pr, va:a.va+s.va, fj:a.fj+s.fj, fi:a.fi+s.fi, inc:a.inc+s.inc, hs:a.hs+s.hs }), { pr:0, va:0, fj:0, fi:0, inc:0, hs:0 });
    const totPct = (diasHabiles * emps.rows.length) > 0 ? (totals.pr + totals.va + totals.fj) / (diasHabiles * emps.rows.length) : 0;
    const totRow = wsR.addRow(['TOTALES', '', '', '', totals.pr, totals.va, totals.fj, totals.fi, totals.inc, parseFloat(totals.hs.toFixed(1)), totPct]);
    totRow.eachCell(c => {
      c.border = allBorders;
      c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.totBg } };
      c.font = { bold: true, size: 10 };
      c.alignment = { horizontal: 'center', vertical: 'middle' };
    });
    totRow.getCell(1).alignment = { horizontal: 'left', vertical: 'middle' };
    totRow.getCell(11).numFmt = '0%';
    totRow.height = 22;

    wsR.autoFilter = { from: 'A4', to: `K${4 + emps.rows.length}` };

    // ── HOJAS POR EMPLEADO ──
    emps.rows.forEach((emp, idx) => {
      const s = empStats[idx];
      const sheetName = (emp.nombre || 'Emp').replace(/[\\\/\?\*\[\]:]/g, '').slice(0, 31);
      const ws = wb.addWorksheet(sheetName);
      ws.columns = [
        { width: 14 }, { width: 14 }, { width: 20 }, { width: 10 }, { width: 10 }, { width: 8 }, { width: 38 }
      ];

      const r1 = ws.addRow([emp.nombre]);
      r1.font = { bold: true, size: 14, color: { argb: colors.blue.bg } };
      ws.mergeCells('A1:G1');
      const r2 = ws.addRow([`Legajo: ${emp.legajo || '—'}  ·  Sector: ${emp.area || '—'}  ·  Sucursal: ${emp.sucursal || '—'}  ·  Período: ${desde.split('-').reverse().join('/')} al ${hasta.split('-').reverse().join('/')}`]);
      r2.font = { size: 10, color: { argb: '6B6876' } };
      ws.mergeCells('A2:G2');
      ws.addRow([]);

      const statLabels = ws.addRow(['Presentes','Vacaciones','F. Justif.','F. Injustif.','Fichaje Incompl.','Hs Totales','% Asistencia']);
      statLabels.eachCell(c => {
        c.font = { bold: true, size: 9, color: { argb: '6B6876' } };
        c.alignment = { horizontal: 'center' };
      });
      const statVals = ws.addRow([s.pr, s.va, s.fj, s.fi, s.inc, s.hs, s.pct / 100]);
      statVals.getCell(1).font = { bold: true, size: 16, color: { argb: colors.green.fg } };
      statVals.getCell(2).font = { bold: true, size: 16, color: { argb: colors.vacBlue.fg } };
      statVals.getCell(3).font = { bold: true, size: 16, color: { argb: colors.yellow.fg } };
      statVals.getCell(4).font = { bold: true, size: 16, color: { argb: colors.red.fg } };
      statVals.getCell(5).font = { bold: true, size: 16, color: { argb: colors.orange.fg } };
      statVals.getCell(6).font = { bold: true, size: 16 };
      statVals.getCell(7).font = { bold: true, size: 16, color: { argb: colors.green.fg } };
      statVals.getCell(7).numFmt = '0%';
      statVals.eachCell(c => { c.alignment = { horizontal: 'center' }; });
      statVals.height = 24;

      ws.addRow([]);

      const detHead = ws.addRow(['Fecha','Día','Estado','Entrada','Salida','Hs','Observaciones']);
      detHead.eachCell(c => {
        c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.blue.bg } };
        c.font = { bold: true, size: 10, color: { argb: 'FFFFFF' } };
        c.alignment = { horizontal: 'center', vertical: 'middle' };
        c.border = allBorders;
      });
      detHead.getCell(7).alignment = { horizontal: 'left', vertical: 'middle' };
      detHead.height = 20;

      dias.forEach(d => {
        const fFmt = d.fecha.split('-').reverse().join('/');
        let estado, ent='—', sal='—', h='—', obs='', rowColor=null;

        if (d.dow === 0) {
          estado = 'Fin de semana'; rowColor = colors.weekend;
        } else if (nlSet.has(d.fecha)) {
          estado = 'Feriado'; rowColor = colors.feriado;
        } else {
          const reg = regMap[emp.id + '_' + d.fecha];
          if (reg) {
            const tieneEnt = reg.hora_entrada && reg.hora_entrada !== '00:00:00';
            const tieneSal = reg.hora_salida && reg.hora_salida !== '00:00:00';
            if (reg.tipo === 'presente') {
              const turnoInc = reg.observaciones && reg.observaciones.includes('?');
              const incomp = (tieneEnt && !tieneSal) || (!tieneEnt && tieneSal) || turnoInc;
              estado = incomp ? 'Fichaje Incompleto' : 'Presente';
              rowColor = incomp ? colors.orange : colors.green;
            } else if (reg.tipo === 'vacaciones') { estado = 'Vacaciones'; rowColor = colors.vacBlue; }
            else if (reg.tipo === 'falta_justificada') { estado = 'Falta Justificada'; rowColor = colors.yellow; }
            else if (reg.tipo === 'falta_injustificada') { estado = 'Falta Injustificada'; rowColor = colors.red; }
            else { estado = reg.tipo; }
            ent = tieneEnt ? reg.hora_entrada.slice(0,5) : '—';
            sal = tieneSal ? reg.hora_salida.slice(0,5) : '—';
            h = reg.hs_trabajadas ? parseFloat(reg.hs_trabajadas) : '—';
            obs = reg.observaciones || '';
          } else if (d.fecha < hoyStr) {
            estado = 'Falta Injustificada'; rowColor = colors.red; obs = 'Sin fichaje';
          } else {
            estado = '—';
          }
        }

        const row = ws.addRow([fFmt, dowNames[d.dow], estado, ent, sal, h, obs]);
        row.eachCell(c => {
          c.border = allBorders;
          c.alignment = { horizontal: 'center', vertical: 'middle' };
        });
        row.getCell(7).alignment = { horizontal: 'left', vertical: 'middle', wrapText: true };

        if (rowColor) {
          row.getCell(3).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: rowColor.bg } };
          row.getCell(3).font = { bold: true, color: { argb: rowColor.fg } };
        }
      });
    });

    const meses = ['ene','feb','mar','abr','may','jun','jul','ago','sep','oct','nov','dic'];
    const dD = new Date(desde + 'T12:00:00');
    const hD = new Date(hasta + 'T12:00:00');
    const fname = `Asistencia_${filterLabel.replace(/[^a-zA-Z0-9áéíóúñÁÉÍÓÚÑ ]/g,'').replace(/ /g,'_')}_${String(dD.getDate()).padStart(2,'0')}${meses[dD.getMonth()]}-${String(hD.getDate()).padStart(2,'0')}${meses[hD.getMonth()]}.xlsx`;

    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${fname}"`);
    const buf = await wb.xlsx.writeBuffer();
    res.send(Buffer.from(buf));
  } catch(e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/asistencia/adjunto', async (req, res) => {
  const { path } = req.query;
  if (!path || !path.startsWith('/media/legajos/adjunto/')) return res.status(400).json({ error: 'Ruta inválida' });
  try {
    const sessionCookie = await fichaYaLogin();
    const adjRes = await fetch(FICHAYA_URL + path, { headers: { 'Cookie': sessionCookie }, redirect: 'follow' });
    if (!adjRes.ok) return res.status(adjRes.status).json({ error: 'No se pudo obtener el adjunto' });
    const ct = adjRes.headers.get('content-type') || 'application/octet-stream';
    res.setHeader('Content-Type', ct);
    const buf = Buffer.from(await adjRes.arrayBuffer());
    res.send(buf);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── CRON: sync automático cada hora de 8:00 a 18:00 AR + 22:00 AR ──
// 8-18 AR = 11-21 UTC (cada hora en punto)
cron.schedule('0 11-21 * * *', async () => {
  const mes = new Date().toISOString().slice(0, 7);
  const arHour = new Date().getUTCHours() - 3;
  console.log(`[CRON] Sync automático ${arHour}:00 AR - mes: ${mes}`);
  try {
    const r = await syncFichaYaMes(mes);
    console.log(`[CRON] Sync completado: ${r.registros} registros, ${r.empleados_nuevos} empleados nuevos, ${r.justificaciones || 0} justificaciones`);
  } catch (e) { console.error('[CRON] Error sync:', e.message); }
});

// 22:00 AR = 01:00 UTC
cron.schedule('0 1 * * *', async () => {
  const mes = new Date().toISOString().slice(0, 7);
  console.log(`[CRON] Sync automático 22:00 AR - mes: ${mes}`);
  try {
    const r = await syncFichaYaMes(mes);
    console.log(`[CRON] Sync completado: ${r.registros} registros, ${r.empleados_nuevos} empleados nuevos, ${r.justificaciones || 0} justificaciones`);
  } catch (e) { console.error('[CRON] Error sync:', e.message); }
});

// Servir páginas
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));
app.get('/panel', (req, res) => res.sendFile(path.join(__dirname, 'public', 'panel.html')));
app.get('/facturacion', (req, res) => res.sendFile(path.join(__dirname, 'public', 'facturacion.html')));
app.get('/calculo-facturas', (req, res) => res.sendFile(path.join(__dirname, 'public', 'calculo-facturas.html')));
app.get('/cuentas-corrientes', (req, res) => res.sendFile(path.join(__dirname, 'public', 'cuentas-corrientes.html')));
app.get('/conciliacion-bancaria', (req, res) => res.sendFile(path.join(__dirname, 'public', 'conciliacion-bancaria.html')));
app.get('/actividad', (req, res) => res.sendFile(path.join(__dirname, 'public', 'actividad.html')));
app.get('/pendientes-acreditacion', (req, res) => res.sendFile(path.join(__dirname, 'public', 'pendientes-acreditacion.html')));
app.get('/tickets', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tickets.html')));
app.get('/administracion', (req, res) => res.sendFile(path.join(__dirname, 'public', 'administracion.html')));
app.get('/tareas', (req, res) => res.sendFile(path.join(__dirname, 'public', 'tareas.html')));
app.get('/cuentas-pagar', (req, res) => res.sendFile(path.join(__dirname, 'public', 'cuentas-pagar.html')));
app.get('/transporte', (req, res) => res.sendFile(path.join(__dirname, 'public', 'transporte.html')));
app.get('/presupuesto', (req, res) => res.sendFile(path.join(__dirname, 'public', 'presupuesto.html')));
app.get('/asistencia', (req, res) => res.sendFile(path.join(__dirname, 'public', 'asistencia.html')));
app.get('/bancos', (req, res) => res.sendFile(path.join(__dirname, 'public', 'bancos.html')));
app.get('/rendicion-repartidores', (req, res) => res.sendFile(path.join(__dirname, 'public', 'rendicion-repartidores.html')));
app.get('/polizas', (req, res) => res.sendFile(path.join(__dirname, 'public', 'polizas.html')));

// ── RENDICIÓN DE REPARTIDORES ───────────────────────────────────────────────
// Guarda los comprobantes de cada repartidor (cliente en Chess) en cada sync y
// lleva la conciliación manual: marcar ok o agrupar faltantes con anticipos.
// Chess sólo informa comprobantes con saldo abierto: si uno deja de venir, se
// marca enChess=false (cancelado/imputado en Chess) pero no se borra.
const REPARTIDORES_INICIALES = [
  { codigo: '439', nombre: 'DIUBERTI JORGE RAFAEL' },
  { codigo: '505', nombre: 'ANDREONE ALBERTO EZEQUIEL' },
  { codigo: '492', nombre: 'COMAS MARCOS ISAIAS' },
  { codigo: '577', nombre: 'PEREYRA ESTEBAN GABRIEL' },
  { codigo: '570', nombre: 'QUIROGA DIEGO' },
  { codigo: '357', nombre: 'ROMERO HECTOR OMAR' },
  { codigo: '410', nombre: 'GAGO NUÑEZ JAVIER EMMANUEL' },
  { codigo: '481', nombre: 'DIAZ ARIAS FABIO IDELFONZO' },
  { codigo: '456', nombre: 'ACOSTA CARLOS MANUEL' },
];

async function repLeer(periodo, porDefecto) {
  const r = await pool.query('SELECT datos FROM datos_modulos WHERE modulo=$1 AND periodo=$2', ['repartidores', periodo]);
  return r.rows.length ? r.rows[0].datos : porDefecto;
}
async function repGuardar(periodo, datos) {
  await pool.query(
    `INSERT INTO datos_modulos (modulo, periodo, datos, updated_at) VALUES ($1, $2, $3, NOW())
     ON CONFLICT (modulo, periodo) DO UPDATE SET datos = $3, updated_at = NOW()`,
    ['repartidores', periodo, JSON.stringify(datos)]
  );
}
async function repLista() {
  const lista = await repLeer('lista', null);
  if (lista) return lista;
  await repGuardar('lista', REPARTIDORES_INICIALES);
  return REPARTIDORES_INICIALES;
}

// rows = filas crudas del Excel "saldoTotalDeudores" con detalle (plDet=true)
async function syncRepartidoresDesdeChess(rows) {
  if (!rows || !rows.length || !('Cliente' in rows[0])) return null;
  const lista = await repLista();
  const codigos = new Set(lista.map(r => String(r.codigo)));
  const comps = await repLeer('comprobantes', {});
  const ahora = new Date().toISOString();
  const txt = v => (v === 0 || v == null) ? '' : String(v).trim(); // el cron lee con defval 0
  const num = v => typeof v === 'number' ? v : (parseFloat(String(v).replace(/[^\d.,-]/g, '').replace(',', '.')) || 0);
  const fechaXl = v => (typeof v === 'number' && v > 40000) ? new Date(Math.round((v - 25569) * 86400 * 1000)).toISOString().slice(0, 10) : '';
  const vistos = new Set();
  let nuevos = 0;
  for (const r of rows) {
    const cli = txt(r['Cliente']).replace(/^0+/, '');
    if (!codigos.has(cli)) continue;
    const letra = txt(r['Letra']);
    const key = [cli, txt(r['Comprobante']), letra, String(r['Serie'] || 0), String(r['Número'] || 0)].join('|');
    vistos.add(key);
    const prev = comps[key];
    if (!prev) nuevos++;
    comps[key] = {
      key, cliente: cli,
      tipo: txt(r['Descripción Comprobante']).toUpperCase(),
      numero: (letra ? letra + ' ' : '') + String(r['Serie'] || 0).padStart(4, '0') + '-' + String(r['Número'] || 0).padStart(8, '0'),
      fecha: fechaXl(r['Fecha']),
      importe: Math.round(num(r['Importe Total']) * 100) / 100,
      saldo: Math.round(num(r['Saldo']) * 100) / 100,
      sucursal: txt(r['Descripción Sucursal']),
      enChess: true,
      primeraVez: prev ? prev.primeraVez : ahora,
      ultimaVez: ahora,
    };
  }
  for (const k of Object.keys(comps)) {
    const c = comps[k];
    if (codigos.has(c.cliente) && c.enChess && !vistos.has(k)) { c.enChess = false; c.salioDeChess = ahora; }
  }
  await repGuardar('comprobantes', comps);
  // Padrón de clientes (código → razón social) para completar el nombre al asignar clientes a un faltante
  if ('Razón social' in rows[0]) {
    const padron = await repLeer('clientesChess', {});
    for (const r of rows) {
      const cod = txt(r['Cliente']).replace(/^0+/, '');
      const rs = txt(r['Razón social']);
      if (cod && rs) padron[cod] = rs.replace(/^\d+\s*-\s*/, '');
    }
    await repGuardar('clientesChess', padron);
  }
  await repGuardar('sync', { fecha: ahora, nuevos, total: vistos.size });
  return { nuevos, total: vistos.size };
}

async function chessLogin() {
  const chessUser = process.env.CHESS_USER || 'aldana';
  const chessPass = process.env.CHESS_PASS;
  if (!chessPass) throw new Error('Credenciales Chess no configuradas (CHESS_PASS)');
  const loginBody = querystring.stringify({ j_username: chessUser, j_password: chessPass });
  const loginRes = await httpsRequest({
    hostname: 'delpalacio.chesserp.com', path: '/AR459/static/auth/j_spring_security_check', method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(loginBody), 'Referer': 'https://delpalacio.chesserp.com/AR459/', 'Origin': 'https://delpalacio.chesserp.com' }
  }, loginBody);
  const cookies = (loginRes.headers['set-cookie'] || []).map(c => c.split(';')[0]).join('; ');
  if (!cookies.includes('JSESSIONID')) throw new Error('Login Chess fallido');
  return { cookies, chessUser };
}

// Padrón completo de clientes de Chess (todos, tengan o no saldo), con la misma búsqueda que usa
// el maestro de clientes de Chess (clientes/buscarCliente), de a páginas. Devuelve { codigo: nombre }.
async function descargarPadronClientesChess() {
  const { cookies, chessUser } = await chessLogin();
  const padron = {};
  const top = 100;   // Chess acepta como máximo 100 por pedido
  let total = null, pagina = 0, piSuc = 'null', primeraRespuesta = '';
  for (let skip = 0; pagina < 1000; skip += top, pagina++) {
    const qs = querystring.stringify({ pcFil: '', piSuc, piSkip: skip, piTop: top, pcOrd: '', plAnu: 'false', pcUsu: chessUser, plRet: 'true' });
    const r = await httpsRequest({
      hostname: 'delpalacio.chesserp.com', path: '/AR459/web/api/clientes/buscarCliente?' + qs, method: 'GET',
      headers: { 'Cookie': cookies, 'Referer': 'https://delpalacio.chesserp.com/AR459/', 'Accept': 'application/json, text/plain, */*' }
    });
    let j = null;
    try { j = JSON.parse(r.body); } catch (e) { }
    const arr = (j && j.dsClientes && j.dsClientes.eClientes) || [];
    if (!pagina) primeraRespuesta = String(r.body || '').slice(0, 300);
    if (!arr.length && !pagina && piSuc === 'null') { piSuc = '0'; skip -= top; pagina--; continue; }   // reintento con sucursal 0
    if (total === null) total = Number(j && j.piRec) || 0;
    for (const c of arr) {
      const cod = String(c.idcliente == null ? '' : c.idcliente).trim().replace(/^0+/, '');
      const nom = String(c.nomcli || c.razsoc || '').trim();
      if (cod && nom) padron[cod] = nom;
    }
    if (arr.length < top || (total && skip + top >= total)) break;
  }
  return { padron, total, cantidad: Object.keys(padron).length, primeraRespuesta };
}

async function actualizarPadronClientes() {
  const r = await descargarPadronClientesChess();
  if (!r.cantidad) throw new Error('Chess no devolvió clientes: ' + r.primeraRespuesta);
  const padron = await repLeer('clientesChess', {});
  Object.assign(padron, r.padron);   // el nombre de Chess pisa al escrito a mano
  await repGuardar('clientesChess', padron);
  return { total: r.total, cargados: r.cantidad, padron: Object.keys(padron).length };
}

async function descargarFilasSaldosChess() {
  const { cookies } = await chessLogin();
  const dataRes = await httpsRequest({
    hostname: 'delpalacio.chesserp.com',
    path: '/AR459/web/api/saldoTotalDeudores/exportarExcel?pcEmp=0&pcSucur=1,%202&piLineaCredito=1&pdFecsal=null&pcDocs=-1&plactual=true&plDet=true&plApertura=false',
    method: 'GET',
    headers: { 'Cookie': cookies, 'Referer': 'https://delpalacio.chesserp.com/AR459/', 'Accept': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,*/*' },
    binary: true
  });
  let meta;
  try { meta = JSON.parse(dataRes.body.toString('utf8')); } catch (e) { throw new Error('Respuesta inesperada de Chess'); }
  if (!meta.pcfile) throw new Error('Chess no devolvió el archivo');
  const fileRes = await httpsRequest({
    hostname: 'delpalacio.chesserp.com', path: '/AR459' + meta.pcfile, method: 'GET',
    headers: { 'Cookie': cookies, 'Referer': 'https://delpalacio.chesserp.com/AR459/' }, binary: true
  });
  if (!fileRes.body || fileRes.body.length < 100) throw new Error('Excel vacío');
  const wb = XLSX.read(fileRes.body, { type: 'buffer' });
  return XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
}

function limpiarClientes(v) {
  if (!Array.isArray(v)) return null;
  const r2s = n => Math.round((Number(n) || 0) * 100) / 100;
  return v.map(c => ({
    cliente: String(c.cliente || '').trim().replace(/^0+/, '').slice(0, 20),
    nombre: String(c.nombre || '').trim().slice(0, 120),
    importe: r2s(c.importe),
    pagado: r2s(c.pagado),
  })).filter(c => c.cliente && c.importe > 0);
}

// Chess solo informa clientes con saldo abierto: los nombres escritos a mano se guardan en el
// padrón para la próxima vez (si después aparecen en Chess, la descarga los pisa con el de Chess).
async function recordarNombres(cls) {
  const nuevos = (cls || []).filter(c => c.cliente && c.nombre);
  if (!nuevos.length) return;
  const padron = await repLeer('clientesChess', {});
  let cambio = false;
  for (const c of nuevos) if (!padron[c.cliente]) { padron[c.cliente] = c.nombre; cambio = true; }
  if (cambio) await repGuardar('clientesChess', padron);
}

app.post('/api/repartidores/padron-clientes', async (req, res) => {
  try { res.json({ ok: true, ...(await actualizarPadronClientes()) }); }
  catch (err) { console.error('padron clientes:', err.message); res.status(500).json({ error: err.message }); }
});

app.get('/api/repartidores/clientes-chess', async (req, res) => {
  try { res.json(await repLeer('clientesChess', {})); }
  catch (err) { res.status(500).json({ error: 'Error al leer' }); }
});

app.get('/api/repartidores', async (req, res) => {
  try {
    const [lista, comprobantes, conciliacion, sync] = await Promise.all([
      repLista(), repLeer('comprobantes', {}), repLeer('conciliacion', { items: {}, grupos: {} }), repLeer('sync', null)
    ]);
    res.json({ lista, comprobantes, conciliacion, sync });
  } catch (err) {
    console.error('repartidores get:', err);
    res.status(500).json({ error: 'Error al leer' });
  }
});

app.post('/api/repartidores/actualizar', async (req, res) => {
  try {
    const rows = await descargarFilasSaldosChess();
    const r = await syncRepartidoresDesdeChess(rows);
    if (!r) return res.status(502).json({ error: 'Formato de Chess no reconocido' });
    res.json({ ok: true, ...r });
  } catch (err) {
    console.error('repartidores actualizar:', err.message);
    res.status(500).json({ error: err.message || 'Error al conectar con Chess' });
  }
});

// Acciones: 'ok' marca comprobantes (o la diferencia de un grupo) como resueltos;
// 'conciliar' agrupa comprobantes y/o grupos previos; 'deshacer' revierte.
// Los grupos se seleccionan como 'g:<id>'.
app.post('/api/repartidores/conciliacion', async (req, res) => {
  const { accion, keys, nota, username, soloDiferencia } = req.body || {};
  if (!accion || !Array.isArray(keys) || !keys.length) return res.status(400).json({ error: 'Faltan datos' });
  try {
    const conc = await repLeer('conciliacion', { items: {}, grupos: {} });
    conc.items = conc.items || {}; conc.grupos = conc.grupos || {};
    const ahora = new Date().toISOString();
    const quien = username || '';
    const gIds = keys.filter(k => k.startsWith('g:')).map(k => k.slice(2));
    const cKeys = keys.filter(k => !k.startsWith('g:'));

    if (accion === 'ok') {
      for (const k of cKeys) conc.items[k] = { estado: 'ok', nota: nota || '', usuario: quien, fecha: ahora };
      for (const g of gIds) if (conc.grupos[g]) Object.assign(conc.grupos[g], { diferenciaOk: true, notaOk: nota || '', usuarioOk: quien, fechaOk: ahora });
    } else if (accion === 'conciliar') {
      const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      let todas = [...cKeys];
      const notas = [];
      let parcialPrevio = 0;
      for (const g of gIds) {
        const prev = conc.grupos[g];
        if (!prev) continue;
        todas = todas.concat(prev.keys);
        if (prev.nota) notas.push(prev.nota);
        parcialPrevio += Number(prev.parcial) || 0;
        delete conc.grupos[g];
      }
      if (nota) notas.push(nota);
      conc.grupos[id] = { id, keys: todas, nota: notas.join(' · '), usuario: quien, fecha: ahora };
      // parcial: monto conciliado de lo seleccionado; el resto (suma - parcial) queda pendiente.
      // Al unir grupos que ya tenían parciales, se acumulan.
      // La pantalla manda parcialTotal (ya descontado lo que Chess canceló) y base (suma de saldos
      // al conciliar), para no volver a restar lo que Chess imputó después.
      const parcialNuevo = Math.round((Number(req.body.parcial) || 0) * 100) / 100;
      const parcialTotal = req.body.parcialTotal != null
        ? Math.round((Number(req.body.parcialTotal) || 0) * 100) / 100
        : Math.round((parcialPrevio + parcialNuevo) * 100) / 100;
      if (parcialTotal) {
        conc.grupos[id].parcial = parcialTotal;
        if (req.body.base != null) conc.grupos[id].base = Math.round((Number(req.body.base) || 0) * 100) / 100;
      }
      // cerrar: "ya no falta nada", la diferencia queda registrada en el grupo y no como pendiente
      if (req.body.cerrar) Object.assign(conc.grupos[id], { diferenciaOk: true, notaOk: '', usuarioOk: quien, fechaOk: ahora });
      // clientes: lo pendiente lo deben esos clientes (cada uno con su importe y lo que ya pagó);
      // el resto de la conciliación es la diferencia que se le cobra al repartidor
      const cls = limpiarClientes(req.body.clientes);
      if (cls) { conc.grupos[id].clientes = cls; delete conc.grupos[id].parcial; delete conc.grupos[id].base; await recordarNombres(cls); }
      for (const k of todas) conc.items[k] = { estado: 'grupo', grupo: id, usuario: quien, fecha: ahora };
    } else if (accion === 'clientes') {
      // Cambiar los clientes de una conciliación existente ('g:<id>')
      const cls = limpiarClientes(req.body.clientes) || [];
      await recordarNombres(cls);
      for (const g of gIds) {
        const gr = conc.grupos[g];
        if (!gr) continue;
        if (cls.length) { gr.clientes = cls; delete gr.parcial; delete gr.base; delete gr.diferenciaOk; }
        else delete gr.clientes;
      }
    } else if (accion === 'nota') {
      // Nota libre sobre un comprobante (o sobre un grupo 'g:<id>'); texto vacío la borra
      conc.notas = conc.notas || {};
      const texto = String(nota || '').trim().slice(0, 500);
      // limpiarItems: la nota que se ve reemplaza a todas (la del grupo, las de sus comprobantes
      // y la que se escribió al marcar ok); así borrarla la borra de verdad
      const limpiar = !!req.body.limpiarItems;
      for (const k of cKeys) {
        if (texto) conc.notas[k] = { texto, usuario: quien, fecha: ahora };
        else delete conc.notas[k];
        if (limpiar && conc.items[k]) conc.items[k].nota = '';
      }
      for (const g of gIds) {
        const gr = conc.grupos[g];
        if (!gr) continue;
        gr.nota = texto;
        if (limpiar) { for (const k of gr.keys) delete conc.notas[k]; gr.notaOk = ''; }
      }
    } else if (accion === 'deshacer') {
      for (const k of cKeys) delete conc.items[k];
      for (const g of gIds) {
        const prev = conc.grupos[g];
        if (!prev) continue;
        if (soloDiferencia) { delete prev.diferenciaOk; delete prev.notaOk; delete prev.usuarioOk; delete prev.fechaOk; continue; }
        for (const k of prev.keys) if (conc.items[k] && conc.items[k].grupo === g) delete conc.items[k];
        delete conc.grupos[g];
      }
    } else {
      return res.status(400).json({ error: 'Acción desconocida' });
    }
    await repGuardar('conciliacion', conc);
    res.json({ ok: true, conciliacion: conc });
  } catch (err) {
    console.error('repartidores conciliacion:', err);
    res.status(500).json({ error: 'Error al guardar' });
  }
});

// ── AUTO-SYNC CHESS CC (cron cada hora de 7 a 19 hs Argentina) ──────────────
async function autoSyncChessCC() {
  const chessUser = process.env.CHESS_USER || 'aldana';
  const chessPass = process.env.CHESS_PASS;
  if (!chessPass) { console.log('[chess-cron] Sin CHESS_PASS, omitiendo'); return; }

  try {
    console.log('[chess-cron] Iniciando sincronización automática...');
    // 1. Login
    const loginBody = querystring.stringify({ j_username: chessUser, j_password: chessPass });
    const loginRes = await httpsRequest({
      hostname: 'delpalacio.chesserp.com',
      path: '/AR459/static/auth/j_spring_security_check',
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'Content-Length': Buffer.byteLength(loginBody), 'Referer': 'https://delpalacio.chesserp.com/AR459/', 'Origin': 'https://delpalacio.chesserp.com' }
    }, loginBody);
    const setCookies = loginRes.headers['set-cookie'] || [];
    const cookies = setCookies.map(c => c.split(';')[0]).join('; ');
    if (!cookies.includes('JSESSIONID')) { console.log('[chess-cron] Login fallido'); return; }

    // 2. Solicitar Excel
    const dataRes = await httpsRequest({
      hostname: 'delpalacio.chesserp.com',
      path: '/AR459/web/api/saldoTotalDeudores/exportarExcel?pcEmp=0&pcSucur=1,%202&piLineaCredito=1&pdFecsal=null&pcDocs=-1&plactual=true&plDet=true&plApertura=false',
      method: 'GET',
      headers: { 'Cookie': cookies, 'Referer': 'https://delpalacio.chesserp.com/AR459/', 'Accept': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,*/*' },
      binary: true
    });
    let filePath;
    try {
      const meta = JSON.parse(dataRes.body.toString('utf8'));
      if (!meta.pcfile) throw new Error('sin pcfile');
      filePath = meta.pcfile;
    } catch(e) { console.log('[chess-cron] Respuesta inesperada de Chess'); return; }

    // 3. Descargar Excel
    const fileRes = await httpsRequest({
      hostname: 'delpalacio.chesserp.com',
      path: '/AR459' + filePath,
      method: 'GET',
      headers: { 'Cookie': cookies, 'Referer': 'https://delpalacio.chesserp.com/AR459/' },
      binary: true
    });
    if (!fileRes.body || fileRes.body.length < 100) { console.log('[chess-cron] Excel vacío'); return; }

    // 4. Procesar Excel
    const wb = XLSX.read(fileRes.body, { type: 'buffer' });
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: 0 });
    if (!rows.length) { console.log('[chess-cron] Sin filas'); return; }

    try {
      const rep = await syncRepartidoresDesdeChess(rows);
      if (rep) console.log('[chess-cron] Repartidores: ' + rep.total + ' comprobantes (' + rep.nuevos + ' nuevos)');
    } catch(e) { console.error('[chess-cron] Error repartidores:', e.message); }

    const res = processChessRows(rows);
    if (!res) { console.log('[chess-cron] Formato no reconocido'); return; }

    // 5. Guardar en DB
    const payload = { data: res.data, multi: res.multi, grupos: res.grupos, fecha: res.fecha, detalleClientes: res.detalleClientes || {}, _savedAt: new Date().toISOString() };
    await pool.query(
      `INSERT INTO datos_modulos (modulo, periodo, datos, updated_at) VALUES ($1, $2, $3, NOW())
       ON CONFLICT (modulo, periodo) DO UPDATE SET datos = $3, updated_at = NOW()`,
      ['cobranzas', 'current', JSON.stringify(payload)]
    );
    console.log('[chess-cron] OK — ' + res.data.length + ' clientes sincronizados a las ' + new Date().toLocaleTimeString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' }));
  } catch(err) {
    console.error('[chess-cron] Error:', err.message);
  }
}

function processChessRows(rows) {
  if (!rows || !rows.length) return null;
  const keys = Object.keys(rows[0]);
  const fc = (...ns) => keys.find(k => ns.some(n => k.toLowerCase().replace(/\s+/g, '').includes(n.toLowerCase().replace(/\s+/g, ''))));
  const tn = v => { if (typeof v === 'number') return v; return parseFloat(String(v).replace(/[^\d.,-]/g, '').replace(',', '.')) || 0; };
  const excelDate = v => { if (!v) return ''; if (typeof v === 'number' && v > 40000) { const d = new Date(Math.round((v-25569)*86400*1000)); return d.toISOString().slice(0,10); } const d = new Date(v); return isNaN(d)?'':d.toISOString().slice(0,10); };
  const sp = s => { const str = String(s || '').trim(); const i = str.indexOf(' - '); return i > 0 ? [str.slice(0,i).trim(), str.slice(i+3).trim()] : ['',str]; };

  const cCli = keys.find(k => k.trim() === 'Cliente');
  const cRazon = keys.find(k => k.trim() === 'Razón social');
  const cSaldo = keys.find(k => k.trim() === 'Saldo');
  const cImporte = keys.find(k => k.trim() === 'Importe Total');
  const cComp = keys.find(k => k.trim() === 'Comprobante');
  const cDescComp = keys.find(k => k.trim() === 'Descripción Comprobante');
  const cNum = keys.find(k => k.trim() === 'Número');
  const cFecha = keys.find(k => k.trim() === 'Fecha');
  const cFechaVto = keys.find(k => k.trim() === 'Fecha Vencido');
  const cMora = keys.find(k => k.trim() === 'Días de Mora');
  const cAntig = keys.find(k => k.trim() === 'Antigüedad deuda');
  const cSucDesc = keys.find(k => k.trim() === 'Descripción Sucursal');
  const cVendDesc = keys.find(k => k.trim() === 'Descripción Vendedor');
  const cConj = keys.find(k => k.trim() === 'Conjunto');
  const cConjDesc = keys.find(k => k.trim() === 'Descripción Conjunto');
  const cLoc = keys.find(k => k.trim() === 'Localidad');
  const cAgrupDesc = keys.find(k => k.trim() === 'Descripción Agrupación');
  if (!cCli) return null;

  let fecha = '—';
  if (cFecha && rows[0][cFecha]) {
    const raw = rows[0][cFecha];
    if (typeof raw === 'number' && raw > 40000) {
      const d = new Date(Math.round((raw-25569)*86400*1000));
      fecha = String(d.getDate()).padStart(2,'0')+'/'+String(d.getMonth()+1).padStart(2,'0')+'/'+d.getFullYear();
    } else {
      const s = String(raw).trim();
      const m = s.match(/^(\d{1,2})[\/-](\d{1,2})[\/-](\d{4})$/);
      if (m) fecha = m[1].padStart(2,'0')+'/'+m[2].padStart(2,'0')+'/'+m[3];
      else fecha = s;
    }
  }

  const CONJ_NAMES = {};
  const map = {}, detalleMap = {};
  for (const r of rows) {
    if (cAgrupDesc && String(r[cAgrupDesc]||'').includes('0005-PC')) continue;
    const _descComp = String(r[cDescComp]||'').toUpperCase();
    if (_descComp.includes('FALTANTE') || _descComp.includes('SOBRANTE')) continue;
    const cliRaw = String(r[cCli] || '').trim();
    const [cod, nomRaw] = sp(cliRaw);
    const rawNom = (cRazon && r[cRazon]) ? String(r[cRazon]).trim() : nomRaw;
    const nom = sp(rawNom)[1] || rawNom;
    if (!nom) continue;
    const rawCode = cod || cliRaw;
    const codigo = rawCode.replace(/^0+/,'') || rawCode;
    const saldo = tn(r[cSaldo]);
    const mora = cMora ? tn(r[cMora]) : 0;
    const antig = cAntig ? tn(r[cAntig]) : 0;
    const suc = cSucDesc ? String(r[cSucDesc]||'').trim() : '';
    const vend = cVendDesc ? String(r[cVendDesc]||'').trim() : '';
    const loc = cLoc ? String(r[cLoc]||'').trim() : '';
    const conjCod = cConj ? String(r[cConj]||'0').trim() : '0';
    const conjNom = cConjDesc ? String(r[cConjDesc]||'').trim() : '';
    const conjStr = (conjCod === '0' || conjCod === '') ? 'Sin conjunto' : conjCod;
    if (conjNom && conjNom !== 'SIN CONJUNTO' && conjCod !== '0') CONJ_NAMES[conjCod] = conjNom;

    const key = codigo || nom;
    if (!map[key]) map[key] = { cliente: nom, codigo, saldo: 0, d7: 0, d15: 0, d30: 0, d60: 0, d60p: 0, antiguedad: 0, cantCbte: 0, vendedor: vend, localidad: loc, sucursal: suc, canal: '', conjuntos: new Set([conjStr]), grupos: [], multiVendedor: false };
    const rec = map[key];
    rec.saldo += saldo;
    rec.cantCbte++;
    rec.antiguedad = Math.max(rec.antiguedad, antig);
    if (!rec.vendedor && vend) rec.vendedor = vend;
    if (!rec.localidad && loc) rec.localidad = loc;
    if (!rec.sucursal && suc) rec.sucursal = suc;
    rec.conjuntos.add(conjStr);
    if (mora <= 0) { /* no vencido */ }
    else if (mora <= 7) rec.d7 += saldo;
    else if (mora <= 15) rec.d15 += saldo;
    else if (mora <= 30) rec.d30 += saldo;
    else if (mora <= 60) rec.d60 += saldo;
    else rec.d60p += saldo;

    if (!detalleMap[key]) detalleMap[key] = [];
    detalleMap[key].push({
      tipo: cComp ? String(r[cComp]||'').trim().toUpperCase() : '',
      desc: cDescComp ? String(r[cDescComp]||'').trim() : '',
      num: cNum ? String(r[cNum]||'').trim() : '',
      fecha: excelDate(r[cFecha]),
      vto: excelDate(r[cFechaVto]),
      saldo,
      importe: cImporte ? tn(r[cImporte]) : 0,
      mora,
      suc
    });
  }

  const data = Object.values(map).map(r => {
    const conjs = [...r.conjuntos];
    r.conjuntos = conjs;
    r.grupos = conjs.filter(c => c !== 'Sin conjunto').map(c => ({ id: c, nombre: CONJ_NAMES[c] || 'Grupo '+c }));
    ['saldo','d7','d15','d30','d60','d60p'].forEach(k => r[k] = Math.round((r[k]||0)*100)/100);
    r.antiguedad = Math.round(r.antiguedad);
    return r;
  });

  const gmap = {};
  for (const r of data) {
    for (const g of r.grupos) {
      if (!gmap[g.id]) gmap[g.id] = { id: g.id, nombre: g.nombre, clientes: [] };
      gmap[g.id].clientes.push({ codigo: r.codigo, cliente: r.cliente, vendedor: r.vendedor, saldo: r.saldo });
    }
  }
  const grupos = Object.values(gmap).map(g => {
    g.clientes.sort((a,b) => b.saldo - a.saldo);
    g.deudaTotal = g.clientes.filter(c => c.saldo > 0).reduce((s,c) => s+c.saldo, 0);
    g.acreedorTotal = g.clientes.filter(c => c.saldo < 0).reduce((s,c) => s+c.saldo, 0);
    return g;
  }).sort((a,b) => b.deudaTotal - a.deudaTotal);

  return { data, multi: {}, grupos, fecha, detalleClientes: detalleMap };
}

// Cron Chess CC: cada hora de 7 a 19 hs Argentina (UTC 10-22)
cron.schedule('0 10-22 * * *', async () => {
  const arHour = new Date().getUTCHours() - 3;
  console.log(`[chess-cron] Cron disparado — ${arHour}:00 AR`);
  try { await autoSyncChessCC(); } catch(e) { console.error('[chess-cron] Error cron:', e.message); }
});

// Padrón completo de clientes de Chess para Rendición repartidores: una vez por día, 7:30 AR (10:30 UTC)
cron.schedule('30 10 * * *', async () => {
  if (!process.env.CHESS_PASS) return;
  try { const r = await actualizarPadronClientes(); console.log('[padron-clientes] OK — ' + r.cargados + ' clientes de Chess'); }
  catch (e) { console.error('[padron-clientes] Error:', e.message); }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, async () => {
  console.log(`Servidor corriendo en puerto ${PORT}`);
  try {
    await initDB();
  } catch (err) {
    console.error('Error al inicializar DB:', err.message);
  }
  // Sync Chess CC al arrancar si estamos en horario (7-19 AR)
  const arH = new Date().getUTCHours() - 3;
  console.log('[chess-cron] Hora AR actual:', arH, '— CHESS_PASS:', process.env.CHESS_PASS ? 'configurada' : 'NO configurada');
  if (arH >= 7 && arH < 20 && process.env.CHESS_PASS) {
    console.log('[chess-cron] Ejecutando sync inicial al arrancar...');
    autoSyncChessCC().catch(e => console.error('[chess-cron] Error sync inicial:', e.message));
  }
});
