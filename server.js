const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const server = http.createServer(app);
// Увеличиваем лимит размера сообщений для передачи файлов
const io = new Server(server, { cors: { origin: "*" }, maxHttpBufferSize: 1e7 });

const USERS_FILE = path.join(__dirname, 'users.json');

let users = new Map();
if (fs.existsSync(USERS_FILE)) {
    try {
        const data = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
        users = new Map(Object.entries(data));
        console.log(`[DB] Загружено ${users.size} пользователей`);
    } catch (e) { console.error("Ошибка чтения БД", e); }
}

function saveUsers() { fs.writeFileSync(USERS_FILE, JSON.stringify(Object.fromEntries(users)), 'utf8'); }
const deviceBlocks = new Map();

function isDeviceBlocked(deviceId) {
  const block = deviceBlocks.get(deviceId);
  if (!block) return false;
  if (block.blockedUntil && Date.now() < block.blockedUntil) return true;
  if (block.blockedUntil && Date.now() >= block.blockedUntil) { deviceBlocks.delete(deviceId); return false; }
  return false;
}

function registerForeignFailed(deviceId) {
  let block = deviceBlocks.get(deviceId);
  if (!block) { block = { failedAttempts: 0, blockedUntil: null }; deviceBlocks.set(deviceId, block); }
  block.failedAttempts += 1;
  if (block.failedAttempts >= 5) { block.blockedUntil = Date.now() + 60 * 60 * 1000; block.failedAttempts = 0; }
}

app.post('/register', (req, res) => {
  const { nick, passwordHash, deviceId, publicKey } = req.body;
  if (!nick || !passwordHash || !deviceId || !publicKey) return res.status(400).json({ error: 'Все поля обязательны' });
  if (!/^@[a-zA-Z0-9]{3,8}$/.test(nick)) return res.status(400).json({ error: 'Неверный формат ника' });
  if (users.has(nick)) return res.status(409).json({ error: 'Ник уже занят' });
  users.set(nick, { passwordHash, publicKey, deviceId, failedAttempts: 0 });
  saveUsers();
  res.json({ success: true });
});

app.post('/login', (req, res) => {
  const { nick, passwordHash, deviceId } = req.body;
  const user = users.get(nick);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  if (isDeviceBlocked(deviceId)) return res.status(429).json({ error: 'Устройство заблокировано на 1 час' });

  if (user.passwordHash === passwordHash) {
    user.failedAttempts = 0; saveUsers();
    return res.json({ success: true, publicKey: user.publicKey });
  } else {
    if (user.deviceId === deviceId) {
      user.failedAttempts += 1;
      if (user.failedAttempts >= 5) { users.delete(nick); saveUsers(); return res.status(403).json({ error: 'Аккаунт уничтожен' }); }
      saveUsers();
      return res.status(401).json({ error: `Неверный пароль. Попытка ${user.failedAttempts}/5` });
    } else {
      registerForeignFailed(deviceId);
      if (isDeviceBlocked(deviceId)) return res.status(429).json({ error: 'Устройство заблокировано' });
      return res.status(401).json({ error: 'Неверный пароль' });
    }
  }
});

app.get('/publickey/:nick', (req, res) => {
  const user = users.get(req.params.nick);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  res.json({ publicKey: user.publicKey });
});

app.post('/burn', (req, res) => {
  const { nick, deviceId } = req.body;
  const user = users.get(nick);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });
  if (user.deviceId !== deviceId) return res.status(403).json({ error: 'Сжигать можно только со своего устройства' });
  users.delete(nick); saveUsers();
  res.json({ success: true });
});

function getOnlineUsers() {
  return Array.from(io.sockets.adapter.rooms.keys()).filter(k => k.startsWith('@'));
}

io.on('connection', (socket) => {
  socket.on('auth', (data) => {
    if (!users.has(data.nick)) return socket.emit('auth_error', { error: 'Пользователь не найден' });
    socket.join(data.nick);
    socket.nick = data.nick;
    socket.emit('auth_ok');
    io.emit('online_users', getOnlineUsers());
  });

  socket.on('add_contact', (data) => {
    io.to(data.target).emit('contact_added', { from: socket.nick });
  });

  socket.on('message', (data) => {
    io.to(data.to).emit('message', { from: socket.nick, payload: data.payload });
  });

  // ТРАНЗИТНЫЙ СЕРВЕР ДЛЯ ФАЙЛОВ (Сервер не хранит, а сразу пересылает)
  socket.on('file_chunk', (data) => {
    io.to(data.to).emit('file_chunk', { 
        from: socket.nick, 
        chunk: data.chunk, 
        filename: data.filename, 
        filetype: data.filetype, 
        isLast: data.isLast 
    });
  });

  socket.on('key_mismatch', (data) => {
    io.to(data.to).emit('key_mismatch_warning', { from: socket.nick });
  });

  socket.on('disconnect', () => {
    if (socket.nick) {
      setTimeout(() => {
        const room = io.sockets.adapter.rooms.get(socket.nick);
        if (!room || room.size === 0) io.emit('online_users', getOnlineUsers());
      }, 100);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🔥 Печкин-сервер на порту ${PORT}`));