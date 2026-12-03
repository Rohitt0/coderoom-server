const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const { Liveblocks } = require("@liveblocks/node");
require('dotenv').config();
const { allowedOrigin } = require('./cors-options');
const { installGithubAuth } = require('./github-auth');
const { randomUUID } = require('node:crypto');

const app = express();

// Initialize Liveblocks
const liveblocks = process.env.LIVEBLOCKS_SECRET_KEY ? new Liveblocks({
  secret: process.env.LIVEBLOCKS_SECRET_KEY,
}) : null;

app.use(
  cors({
    origin: (origin, callback) => callback(null, allowedOrigin(origin)),
    credentials: true,
  })
);

app.use(express.json({ limit: '3mb' }));
installGithubAuth(app);
require('./github-repositories').installRepositories(app);

// 1. Connect to MongoDB
if (process.env.MONGO_URI) mongoose.connect(process.env.MONGO_URI)
  .then(() => console.log("✅ MongoDB Connected"))
  .catch(err => console.log("❌ Connection Error:", err));

// 2. Create the Room Schema
const RoomSchema = new mongoose.Schema({
  roomId: { type: String, required: true, unique: true },
  code: String,
  language: String,
  updatedAt: { type: Date, default: Date.now }
});

const Room = mongoose.model('Room', RoomSchema);

// --- NEW: Liveblocks Auth Endpoint ---
app.post("/api/liveblocks-auth", async (req, res) => {
  const room = req.body?.room;
  if (typeof room !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(room)) return res.status(400).json({ error: 'Invalid room' });
  if (!liveblocks) return res.status(503).json({ error: "Room authorization is not configured on this server." });
  try {
    const user = req.session?.user;
    const session = liveblocks.prepareSession(
      user?.id || `guest-${randomUUID()}`,
      { userInfo: { name: user?.full_name || "Guest", avatar: user?.avatar_url, color: "#a3a3a3" } }
    );

    session.allow(room, session.FULL_ACCESS);

    const { status, body } = await session.authorize();
    res.status(status).send(body);
  } catch (error) {
    console.error("Auth Error:", error);
    res.status(500).send("Authentication failed");
  }
});

// 3. API: Save Code
app.post('/save-code', async (req, res) => {
  if (mongoose.connection.readyState !== 1) return res.status(503).json({ error: "Code storage is unavailable." });
  const { roomId, code, language } = req.body;
  try {
    const room = await Room.findOneAndUpdate(
      { roomId },
      { code, language, updatedAt: Date.now() },
      { upsert: true, new: true }
    );
    res.status(200).json(room);
  } catch (err) {
    res.status(500).send(err);
  }
});

// 4. API: Load Code
app.get('/load-code/:roomId', async (req, res) => {
  if (mongoose.connection.readyState !== 1) return res.status(503).json({ error: "Code storage is unavailable." });
  try {
    const room = await Room.findOne({ roomId: req.params.roomId });
    res.status(200).json(room);
  } catch (err) {
    res.status(500).send(err);
  }
});

// --- UPDATED: Dynamic Port for Render ---
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`🚀 Server running on port ${PORT}`));

app.get("/", (req, res) => {
  res.json({
    status: "ok",
    service: "CodeRoom Server",
  });
});
