const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

const users = new Map();
const deviceBlocks = new Map();
const onlineSockets = new Map();

function isDeviceBlocked(deviceId) {
  const block = deviceBlocks.get(deviceId);
  if (!block) return false;
  if (block.blockedUntil && Date.now() < block.blockedUntil) return true;
  if (block.blockedUntil && Date.now() >= block.blockedUntil) {
    deviceBlocks.delete(deviceId);
    return false;
  }
  return false;
}

function registerForeignFailed(deviceId) {
  let block = deviceBlocks.get(deviceId);
  if (!block) {
    block = { failedAttempts: 0, blockedUntil: null };
    deviceBlocks.set(deviceId, block);
  }
  block.failedAttempts += 1;
  if (block.failedAttempts >= 5) {
    block.blockedUntil = Date.now() + 60 * 60 * 1000;
    block.failedAttempts = 0;
  }
}

app.post('/register', (req, res) => {
  const { nick, passwordHash, deviceId, publicKey } = req.body;
  if (!nick || !passwordHash || !deviceId || !publicKey) {
    return res.status(400).json({ error: 'Все поля обязательны' });
  }
  if (!/^@[a-zA-Z0-9]{3,8}$/.test(nick)) {
    return res.status(400).json({ error: 'Неверный формат ника' });
  }
  if (users.has(nick)) {
    return res.status(409).json({ error: 'Ник уже занят' });
  }
  users.set(nick, { passwordHash, publicKey, deviceId, failedAttempts: 0 });
  console.log(`[REG] ${nick} / ${deviceId}`);
  res.json({ success: true });
});

app.post('/login', (req, res) => {
  const { nick, passwordHash, deviceId } = req.body;
  if (!nick || !passwordHash || !deviceId) {
    return res.status(400).json({ error: 'Все поля обязательны' });
  }
  const user = users.get(nick);
  if (!user) return res.status(404).json({ error: 'Пользователь не найден' });

  if (isDeviceBlocked(deviceId)) {
    return res.status(429).json({ error: 'Устройство заблокировано на 1 час' });
  }

  const isOwnDevice = (user.deviceId === deviceId);

  if (user.passwordHash === passwordHash) {
    user.failedAttempts = 0;
    return res.json({ success: true, publicKey: user.publicKey });
  }

  if (isOwnDevice) {
    user.failedAttempts += 1;
    if (user.failedAttempts >= 5) {
      users.delete(nick);
      console.log(`[BURN] Аккаунт ${nick} уничтожен`);
      return res.status(403).json({ error: 'Аккаунт уничтожен после 5 неверных попыток' });
    }
    return res.status(401).json({ error: `Неверный пароль. Попытка ${user.failedAttempts}/5` });
  } else {
    registerForeignFailed(deviceId);
    const block = deviceBlocks.get(deviceId);
    if (block && block.blockedUntil) {
      return res.status(429).json({ error: 'Устройство заблокировано на 1 час' });
    }
    return res.status(401).json({ error: 'Неверный пароль' });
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
  if (user.deviceId !== deviceId) {
    return res.status(403).json({ error: 'Сжигать аккаунт можно только со своего устройства' });
  }
  users.delete(nick);
  console.log(`[BURN] ${nick} удалён по кнопке`);
  res.json({ success: true });
});

io.on('connection', (socket) => {
  socket.on('auth', (data) => {
    const { nick, deviceId } = data;
    const user = users.get(nick);
    if (!user) {
      socket.emit('auth_error', { error: 'Пользователь не найден' });
      return socket.disconnect();
    }
    onlineSockets.set(nick, socket.id);
    socket.nick = nick;
    socket.emit('auth_ok');
    console.log(`[WS] ${nick} онлайн`);
  });

  socket.on('message', (data) => {
    const { to, payload } = data;
    const from = socket.nick;
    if (!from) return;
    const targetSocketId = onlineSockets.get(to);
    if (targetSocketId) {
      io.to(targetSocketId).emit('message', { from, payload });
    } else {
      socket.emit('message_error', { error: `${to} не в сети` });
    }
  });

  socket.on('disconnect', () => {
    if (socket.nick) {
      onlineSockets.delete(socket.nick);
      console.log(`[WS] ${socket.nick} отключился`);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🔥 Печкин-сервер на порту ${PORT}`));