const express = require('express');
const http = require('http');
const { Server } = require("socket.io");
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: { origin: "*", methods: ["GET", "POST"] },
    maxHttpBufferSize: 1e7 
});

app.use(express.json());
app.use(express.static(__dirname)); 

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

const USERS_FILE = path.join(__dirname, 'users.json');
let users = {}; 
if (fs.existsSync(USERS_FILE)) {
    try { users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch (e) {}
}
function saveUsers() { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2)); }

const onlineUsers = {};      
const offlineMessages = {};  
const blockedDevices = {};   
const foreignAttempts = {};  

function isDeviceBlocked(deviceId) {
    if (blockedDevices[deviceId] && blockedDevices[deviceId] > Date.now()) return true;
    if (blockedDevices[deviceId] && blockedDevices[deviceId] <= Date.now()) delete blockedDevices[deviceId];
    return false;
}

app.post('/register', (req, res) => {
    const { nickname, passwordHash, publicKey, deviceId } = req.body;
    if (!nickname || !passwordHash || !publicKey || !deviceId) return res.status(400).json({ error: "Все поля обязательны" });
    if (isDeviceBlocked(deviceId)) return res.status(403).json({ error: "Устройство заблокировано" });
    if (users[nickname]) return res.status(409).json({ error: "Ник занят" });

    users[nickname] = { passwordHash, publicKey, trustedDeviceId: deviceId, createdAt: Date.now() };
    saveUsers();
    res.json({ success: true });
});

app.post('/login', (req, res) => {
    const { nickname, passwordHash, deviceId } = req.body;
    if (!nickname || !passwordHash || !deviceId) return res.status(400).json({ error: "Все поля обязательны" });
    if (isDeviceBlocked(deviceId)) return res.status(403).json({ error: "Устройство заблокировано" });

    const user = users[nickname];
    if (!user) return res.status(404).json({ error: "Пользователь не найден" });

    if (user.passwordHash !== passwordHash) {
        if (user.trustedDeviceId === deviceId) {
            user.failedAttempts = (user.failedAttempts || 0) + 1;
            if (user.failedAttempts >= 5) {
                delete users[nickname];
                saveUsers();
                return res.status(403).json({ error: "Аккаунт уничтожен из-за 5 неверных попыток." });
            } else {
                saveUsers();
                return res.status(401).json({ error: `Неверный пароль. Осталось попыток: ${5 - user.failedAttempts}` });
            }
        } else {
            if (!foreignAttempts[deviceId]) foreignAttempts[deviceId] = {};
            if (!foreignAttempts[deviceId][nickname]) foreignAttempts[deviceId][nickname] = 0;
            foreignAttempts[deviceId][nickname]++;
            
            if (foreignAttempts[deviceId][nickname] >= 5) {
                blockedDevices[deviceId] = Date.now() + 60 * 60 * 1000;
                delete foreignAttempts[deviceId][nickname];
                return res.status(403).json({ error: "Блокировка устройства на 1 час." });
            }
            return res.status(401).json({ error: "Неверный пароль." });
        }
    }

    if (user.failedAttempts) { user.failedAttempts = 0; saveUsers(); }
    if (foreignAttempts[deviceId] && foreignAttempts[deviceId][nickname]) delete foreignAttempts[deviceId][nickname];
    res.json({ success: true, nickname: nickname });
});

io.on('connection', (socket) => {
    let currentNickname = null;

    socket.on('auth', (data) => {
        const { nickname } = data;
        if (!users[nickname]) return socket.emit('error_msg', { text: "Пользователь не найден" });

        currentNickname = nickname;
        onlineUsers[currentNickname] = socket.id;
        
        io.emit('online_users', Object.keys(onlineUsers));

        if (offlineMessages[currentNickname] && offlineMessages[currentNickname].length > 0) {
            offlineMessages[currentNickname].forEach(msg => socket.emit('message', msg));
            delete offlineMessages[currentNickname];
        }
    });

    socket.on('typing', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('typing', { from: currentNickname });
    });

    socket.on('stop_typing', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('stop_typing', { from: currentNickname });
    });

    socket.on('message', (data) => {
        if (!currentNickname) return; 
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) {
            io.to(recipientSocketId).emit('message', data);
        } else {
            if (!offlineMessages[data.to]) offlineMessages[data.to] = [];
            offlineMessages[data.to].push(data);
            if (offlineMessages[data.to].length > 100) offlineMessages[data.to].shift();
        }
    });

    socket.on('mark_read', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('messages_read', { by: currentNickname });
    });

    socket.on('file_chunk', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) {
            io.to(recipientSocketId).emit('file_chunk', { 
                from: currentNickname, chunk: data.chunk, filename: data.filename, filetype: data.filetype, isLast: data.isLast 
            });
        }
    });

    socket.on('call-request', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) {
            io.to(recipientSocketId).emit('call-request', data);
        } else {
            socket.emit('call-error', { message: "Абонент не в сети" });
        }
    });

    socket.on('call-accepted', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('call-accepted', data);
    });

    socket.on('call-declined', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('call-declined', data);
    });

    socket.on('ice-candidate', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('ice-candidate', data);
    });

    socket.on('call-ended', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('call-ended', data);
    });

    socket.on('disconnect', () => {
        if (currentNickname && onlineUsers[currentNickname] === socket.id) {
            delete onlineUsers[currentNickname];
            io.emit('online_users', Object.keys(onlineUsers));
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🔥 Сервер Печкин запущен на порту ${PORT}`));
