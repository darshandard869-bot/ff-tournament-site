import express from "express";
import pg from "pg";
import crypto from "crypto";

const { Pool } = pg;

const pool = new Pool({
  host: "dpg-dcs7dus8bjmc739631p0-a.singapore-postgres.render.com",
  port: 5432,
  database: "ff_db_o5h2",
  user: "ff_db_o5h2_user",
  password: process.env.PGPASSWORD,
  ssl: { rejectUnauthorized: false },
});


const app = express();
app.use(express.json());
app.use(express.static("public"));
async function initDb() {
  async function initDb(retries = 5) {
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS users (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          username TEXT UNIQUE NOT NULL,
          wallet_balance NUMERIC(12,2) NOT NULL DEFAULT 0.00,
          is_banned BOOLEAN NOT NULL DEFAULT FALSE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
      `);
      // keep your remaining CREATE TABLE statements here
      return;
    } catch (err) {
      console.error(`DB init attempt ${attempt} failed:`, err.message);
      if (attempt === retries) throw err;
      await new Promise((r) => setTimeout(r, 2000));
    }
  }
  }
  
  await pool.query(`
    CREATE TABLE IF NOT EXISTS users (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      username TEXT UNIQUE NOT NULL,
      wallet_balance NUMERIC(12,2) NOT NULL DEFAULT 0.00,
      is_banned BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS tournaments (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      title TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('SOLO','DUO','SQUAD','CS_4V4')),
      team_size INT NOT NULL,
      max_slots INT NOT NULL,
      entry_fee NUMERIC(10,2) NOT NULL DEFAULT 0.00,
      prize_pool NUMERIC(12,2) NOT NULL DEFAULT 0.00,
      map_pool TEXT[] NOT NULL DEFAULT '{}',
      scoring_config JSONB NOT NULL DEFAULT '{}'::jsonb,
      status TEXT NOT NULL DEFAULT 'OPEN',
      starts_at TIMESTAMPTZ NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS tournament_entries (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      captain_user_id UUID NOT NULL REFERENCES users(id),
      slot_number INT NOT NULL,
      team_name TEXT,
      roster JSONB NOT NULL,
      payment_status TEXT NOT NULL DEFAULT 'PENDING',
      lock_expires_at TIMESTAMPTZ,
      total_points INT NOT NULL DEFAULT 0,
      total_kills INT NOT NULL DEFAULT 0,
      booyahs INT NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tournament_id, slot_number),
      UNIQUE (tournament_id, captain_user_id)
    );

    CREATE TABLE IF NOT EXISTS matches (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      tournament_id UUID NOT NULL REFERENCES tournaments(id) ON DELETE CASCADE,
      match_number INT NOT NULL,
      map_name TEXT NOT NULL,
      room_id TEXT,
      room_password TEXT,
      status TEXT NOT NULL DEFAULT 'SCHEDULED',
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tournament_id, match_number)
    );

    CREATE TABLE IF NOT EXISTS match_results (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      match_id UUID NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
      entry_id UUID NOT NULL REFERENCES tournament_entries(id) ON DELETE CASCADE,
      placement INT,
      kills INT NOT NULL DEFAULT 0,
      rounds_won INT NOT NULL DEFAULT 0,
      rounds_lost INT NOT NULL DEFAULT 0,
      points_awarded INT NOT NULL DEFAULT 0,
      UNIQUE (match_id, entry_id)
    );

    CREATE TABLE IF NOT EXISTS transactions (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL REFERENCES users(id),
      tournament_id UUID REFERENCES tournaments(id),
      type TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL,
      gateway_ref TEXT UNIQUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);
}

const MODE_TEAM_SIZE = {
  SOLO: 1,
  DUO: 2,
  SQUAD: 4,
  CS_4V4: 4,
};

// Helper: compute Battle Royale points from placement + kills
function computeBrPoints(placement, kills, scoringConfig) {
  const killPts = Number(scoringConfig?.kill_pts ?? 1);
  const placementMap = scoringConfig?.placement ?? {};
  const placePts = Number(placementMap[String(placement)] ?? 0);
  return placePts + Number(kills || 0) * killPts;
}

// Health check route
app.get("/api/v1/health", async (_req, res) => {
  try {
    await pool.query("SELECT 1");
    res.json({ ok: true, database: "connected" });
  } catch (err) {
    console.error("Health check error:", err);
    res.status(500).json({ ok: false, error: "Database connection failed" });
  }
});

// List tournaments (optional ?mode=SOLO|DUO|SQUAD|CS_4V4)
app.get("/api/v1/tournaments", async (req, res) => {
  const { mode } = req.query;
  try {
    const query = mode
      ? `SELECT * FROM tournaments WHERE mode = $1 ORDER BY starts_at ASC`
      : `SELECT * FROM tournaments ORDER BY starts_at ASC`;
    const params = mode ? [String(mode).toUpperCase()] : [];
    const { rows } = await pool.query(query, params);
    res.json({ tournaments: rows });
  } catch (err) {
    console.error("List tournaments error:", err);
    res.status(500).json({ error: "Failed to load tournaments" });
  }
});

// Get single tournament details + booked slots
app.get("/api/v1/tournaments/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const tRes = await pool.query(`SELECT * FROM tournaments WHERE id = $1`, [id]);
    if (tRes.rowCount === 0) {
      return res.status(404).json({ error: "Tournament not found" });
    }

    const entriesRes = await pool.query(
      `SELECT id, slot_number, team_name, roster, payment_status, lock_expires_at,
              total_points, total_kills, booyahs
       FROM tournament_entries
       WHERE tournament_id = $1
         AND (payment_status = 'CONFIRMED' OR (payment_status = 'PENDING' AND lock_expires_at > NOW()))
       ORDER BY slot_number ASC`,
      [id]
    );

    res.json({
      tournament: tRes.rows[0],
      entries: entriesRes.rows,
    });
  } catch (err) {
    console.error("Get tournament error:", err);
    res.status(500).json({ error: "Failed to load tournament details" });
  }
});

// 1. ATOMIC SLOT LOCK & ENTRY CREATION
app.post("/api/v1/tournaments/:id/slots/lock", async (req, res) => {
  const tournamentId = req.params.id;
  const { userId, slotNumber, teamName, roster } = req.body;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const tRes = await client.query(
      `SELECT id, mode, max_slots, entry_fee, status
       FROM tournaments WHERE id = $1 FOR UPDATE`,
      [tournamentId]
    );
    if (tRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Tournament not found" });
    }

    const tournament = tRes.rows[0];
    if (tournament.status !== "OPEN") {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Registration is closed" });
    }

    const expectedSize = MODE_TEAM_SIZE[tournament.mode];
    if (!Array.isArray(roster) || roster.length !== expectedSize) {
      await client.query("ROLLBACK");
      return res.status(400).json({
        error: `${tournament.mode} requires exactly ${expectedSize} player(s) in roster`,
      });
    }

    const uids = roster.map((p) => String(p.uid || "").trim());
    if (uids.some((u) => !/^\d{8,12}$/.test(u))) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Each Free Fire UID must be 8 to 12 digits" });
    }

    if (new Set(uids).size !== uids.length) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Duplicate Free Fire UIDs in roster" });
    }

    const dupCheck = await client.query(
      `SELECT id FROM tournament_entries
       WHERE tournament_id = $1
         AND (payment_status = 'CONFIRMED' OR (payment_status = 'PENDING' AND lock_expires_at > NOW()))
         AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(roster) elem
           WHERE (elem->>'uid') = ANY($2::text[])
         )`,
      [tournamentId, uids]
    );
    if (dupCheck.rowCount > 0) {
      await client.query("ROLLBACK");
      return res.status(409).json({ error: "One or more UIDs already registered" });
    }

    // Release expired PENDING locks (> 5 minutes old)
    await client.query(
      `DELETE FROM tournament_entries
       WHERE tournament_id = $1
         AND payment_status = 'PENDING'
         AND lock_expires_at < NOW()`,
      [tournamentId]
    );

    const slotNum = Number(slotNumber);
    if (!Number.isInteger(slotNum) || slotNum < 1 || slotNum > tournament.max_slots) {
      await client.query("ROLLBACK");
      return res.status(400).json({ error: "Invalid slot number" });
    }

    const fee = Number(tournament.entry_fee || 0);
    const lockExpiresAt = new Date(Date.now() + 5 * 60 * 1000);
    const initialPaymentStatus = fee === 0 ? "CONFIRMED" : "PENDING";

    if (fee > 0) {
      const walletRes = await client.query(
        `UPDATE users
         SET wallet_balance = wallet_balance - $1
         WHERE id = $2 AND wallet_balance >= $1 AND is_banned = FALSE
         RETURNING wallet_balance`,
        [fee.toFixed(2), userId]
      );
      if (walletRes.rowCount === 0) {
        await client.query("ROLLBACK");
        return res.status(402).json({ error: "Insufficient wallet balance" });
      }
    }

    const entryInsert = await client.query(
      `INSERT INTO tournament_entries
         (tournament_id, captain_user_id, slot_number, team_name, roster, payment_status, lock_expires_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7)
       RETURNING *`,
      [
        tournamentId,
        userId,
        slotNum,
        teamName || null,
        JSON.stringify(roster),
        initialPaymentStatus,
        fee > 0 ? lockExpiresAt : null,
      ]
    );

    if (fee > 0) {
      await client.query(
        `INSERT INTO transactions (user_id, tournament_id, type, amount, gateway_ref)
         VALUES ($1, $2, 'ENTRY_FEE', $3, $4)`,
        [userId, tournamentId, (-fee).toFixed(2), `slot_${crypto.randomUUID()}`]
      );
    }

    await client.query("COMMIT");
    return res.status(201).json({ entry: entryInsert.rows[0] });
  } catch (err) {
    await client.query("ROLLBACK");
    if (err.code === "23505") {
      return res.status(409).json({ error: "Slot already taken or user already entered" });
    }
    console.error("Slot lock error:", err);
    return res.status(500).json({ error: "Internal server error" });
  } finally {
    client.release();
  }
});

// 2. PROTECTED ROOM ID & PASSWORD ENDPOINT (CONFIRMED PLAYERS ONLY, T-15 MINS)
app.get("/api/v1/tournaments/:id/room", async (req, res) => {
  const { id } = req.params;
  const userId = req.query.userId;

  try {
    const { rows } = await pool.query(
      `SELECT t.starts_at, m.match_number, m.map_name, m.room_id, m.room_password, te.payment_status
       FROM tournaments t
       JOIN matches m ON m.tournament_id = t.id
       LEFT JOIN tournament_entries te
         ON te.tournament_id = t.id AND te.captain_user_id = $2
       WHERE t.id = $1
       ORDER BY m.match_number ASC`,
      [id, userId]
    );

    if (!rows.length) {
      return res.status(404).json({ error: "Match not found" });
    }
    if (rows[0].payment_status !== "CONFIRMED") {
      return res.status(403).json({ error: "Confirmed entry required to view Room ID" });
    }

    const startsAtMs = new Date(rows[0].starts_at).getTime();
    const fifteenMinsBefore = startsAtMs - 15 * 60 * 1000;
    if (Date.now() < fifteenMinsBefore) {
      return res.status(425).json({
        error: "Room credentials unlock 15 minutes before match start",
        unlocksAt: new Date(fifteenMinsBefore).toISOString(),
      });
    }

    return res.json({
      rooms: rows.map((r) => ({
        matchNumber: r.match_number,
        mapName: r.map_name,
        roomId: r.room_id,
        roomPassword: r.room_password,
      })),
    });
  } catch (err) {
    console.error("Room reveal error:", err);
    return res.status(500).json({ error: "Failed to fetch room details" });
  }
});

// 3. SUBMIT MATCH RESULTS & RECOMPUTE STANDINGS (BR OR CS_4V4)
app.post("/api/v1/admin/matches/:matchId/results", async (req, res) => {
  const { matchId } = req.params;
  const { results } = req.body;

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const mRes = await client.query(
      `SELECT m.id, m.tournament_id, t.mode, t.scoring_config
       FROM matches m
       JOIN tournaments t ON t.id = m.tournament_id
       WHERE m.id = $1`,
      [matchId]
    );
    if (mRes.rowCount === 0) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Match not found" });
    }

    const { tournament_id: tournamentId, mode, scoring_config: scoringConfig } = mRes.rows[0];

    for (const item of results || []) {
      const isCs = mode === "CS_4V4";
      const pointsAwarded = isCs
        ? Number(item.placement) === 1
          ? 3
          : 0
        : computeBrPoints(item.placement, item.kills, scoringConfig);

      await client.query(
        `INSERT INTO match_results
           (match_id, entry_id, placement, kills, rounds_won, rounds_lost, points_awarded)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (match_id, entry_id) DO UPDATE SET
           placement = EXCLUDED.placement,
           kills = EXCLUDED.kills,
           rounds_won = EXCLUDED.rounds_won,
           rounds_lost = EXCLUDED.rounds_lost,
           points_awarded = EXCLUDED.points_awarded`,
        [
          matchId,
          item.entryId,
          item.placement,
          item.kills ?? 0,
          item.roundsWon ?? 0,
          item.roundsLost ?? 0,
          pointsAwarded,
        ]
      );

      await client.query(
        `UPDATE tournament_entries te
         SET
           total_points = COALESCE(agg.pts, 0),
           total_kills = COALESCE(agg.kills, 0),
           booyahs = COALESCE(agg.booyahs, 0)
         FROM (
           SELECT
             mr.entry_id,
             SUM(mr.points_awarded)::int AS pts,
             SUM(mr.kills)::int AS kills,
             COUNT(*) FILTER (WHERE mr.placement = 1)::int AS booyahs
           FROM match_results mr
           JOIN matches m ON m.id = mr.match_id
           WHERE m.tournament_id = $1 AND mr.entry_id = $2
           GROUP BY mr.entry_id
         ) agg
         WHERE te.id = $2`,
        [tournamentId, item.entryId]
      );
    }

    await client.query("COMMIT");
    return res.json({ status: "updated", count: (results || []).length });
  } catch (err) {
    await client.query("ROLLBACK");
    console.error("Submit results error:", err);
    return res.status(500).json({ error: "Failed to record match results" });
  } finally {
    client.release();
  }
});
const PORT = process.env.PORT || 3000;
initDb()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`FF Tournament Server running on port ${PORT}`);
    });
  })
  .catch((err) => {
    console.error("Failed to initialize database:", err);
    process.exit(1);
  });

