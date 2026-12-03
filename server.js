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
const loginAttempts = {}; 
const userLastSeen = {}; // nick -> timestamp

// --- API РЕГИСТРАЦИИ И ВХОДА ---
app.post('/register', (req, res) => {
    const { nickname, passwordHash, panicPasswordHash, publicKey, deviceId } = req.body;
    const nickRegex = /^[a-z0-9_]{3,15}$/;
    if (!nickRegex.test(nickname)) return res.status(400).json({ error: "Никнейм: только строчные латинские буквы, цифры и _, от 3 до 15 символов." });
    if (!nickname || !passwordHash || !publicKey || !deviceId) return res.status(400).json({ error: "Все поля обязательны" });
    if (users[nickname]) return res.status(409).json({ error: "Этот ник уже занят" });

    users[nickname] = { 
        passwordHash, panicPasswordHash: panicPasswordHash || null, publicKey, trustedDeviceId: deviceId, 
        createdAt: Date.now(), blockedUsers: [], rejectCalls: false, hideReadReceipts: false 
    };
    saveUsers();
    res.json({ success: true });
});

app.post('/login', (req, res) => {
    const { nickname, passwordHash, deviceId } = req.body;
    if (!nickname || !passwordHash || !deviceId) return res.status(400).json({ error: "Все поля обязательны" });

    const user = users[nickname];
    if (!user) return res.status(404).json({ error: "Пользователь не найден" });

    const now = Date.now();
    if (!loginAttempts[deviceId]) loginAttempts[deviceId] = [];
    loginAttempts[deviceId] = loginAttempts[deviceId].filter(t => now - t < 10 * 60 * 1000);

    const attemptsLastMin = loginAttempts[deviceId].filter(t => now - t < 60 * 1000).length;
    const attemptsLast10Min = loginAttempts[deviceId].length;

    if (attemptsLast10Min >= 10) return res.status(403).json({ error: "❌ Бан на 24 часа. 10 неверных попыток за 10 минут." });
    if (attemptsLastMin >= 5) return res.status(403).json({ error: "❌ Бан на 1 час. 5 неверных попыток за минуту." });

    if (user.passwordHash !== passwordHash) {
        loginAttempts[deviceId].push(now); 
        if (user.panicPasswordHash && user.panicPasswordHash === passwordHash) {
            delete users[nickname];
            saveUsers();
            return res.json({ success: true, panic: true }); 
        }
        return res.status(401).json({ error: `Неверный пароль.` });
    }

    delete loginAttempts[deviceId]; 
    res.json({ success: true, nickname: nickname, user: { rejectCalls: user.rejectCalls, blockedUsers: user.blockedUsers, hideReadReceipts: user.hideReadReceipts } });
});

app.post('/settings', (req, res) => {
    const { nickname, action, target, value } = req.body;
    if (!users[nickname]) return res.status(404).json({ error: "Юзер не найден" });
    
    if (action === 'toggleCalls') users[nickname].rejectCalls = value;
    if (action === 'hideReadReceipts') users[nickname].hideReadReceipts = value;
    if (action === 'blockUser') {
        if (!users[nickname].blockedUsers) users[nickname].blockedUsers = [];
        if (value) {
            if (!users[nickname].blockedUsers.includes(target)) users[nickname].blockedUsers.push(target);
        } else {
            users[nickname].blockedUsers = users[nickname].blockedUsers.filter(u => u !== target);
        }
    }
    saveUsers();
    res.json({ success: true, user: { rejectCalls: users[nickname].rejectCalls, blockedUsers: users[nickname].blockedUsers, hideReadReceipts: users[nickname].hideReadReceipts } });
});

// --- WEBSOCKET ---
io.on('connection', (socket) => {
    let currentNickname = null;

    socket.on('auth', (data) => {
        const { nickname } = data;
        if (!users[nickname]) return socket.emit('error_msg', { text: "Пользователь не найден" });

        currentNickname = nickname;
        onlineUsers[currentNickname] = socket.id;
        io.emit('online_users', Object.keys(onlineUsers));
        io.emit('user_status', { nick: currentNickname, status: 'online' });

        if (offlineMessages[currentNickname] && offlineMessages[currentNickname].length > 0) {
            offlineMessages[currentNickname].forEach(msg => socket.emit('message', msg));
            delete offlineMessages[currentNickname];
        }
    });

    socket.on('get_status', (targetNick) => {
        if (onlineUsers[targetNick]) {
            socket.emit('user_status', { nick: targetNick, status: 'online' });
        } else if (userLastSeen[targetNick]) {
            socket.emit('user_status', { nick: targetNick, status: 'offline', lastSeen: userLastSeen[targetNick] });
        } else {
            socket.emit('user_status', { nick: targetNick, status: 'offline', lastSeen: null });
        }
    });

    socket.on('update_avatar', (data) => {
        // Пересылаем аватарку всем, кто в сети (чтобы обновили в кэше)
        socket.broadcast.emit('avatar_updated', { nick: currentNickname, avatar: data.avatar });
    });

    socket.on('typing', (data) => {
        if (users[data.to]?.blockedUsers?.includes(currentNickname)) return;
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('typing', { from: currentNickname });
    });

    socket.on('stop_typing', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('stop_typing', { from: currentNickname });
    });

    socket.on('message', async (data) => {
        if (!currentNickname) return;
        if (users[data.to]?.blockedUsers?.includes(currentNickname)) return;

        if (data.to === 'vovan') {
            setTimeout(() => {
                socket.emit('message', { from: 'vovan', to: currentNickname, text: 'Я Вован. Пока что я сплю... 😎', type: 'text', timestamp: Date.now(), msgId: Date.now().toString() });
            }, 1000);
            return;
        }

        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) {
            io.to(recipientSocketId).emit('message', data);
        } else {
            if (!offlineMessages[data.to]) offlineMessages[data.to] = [];
            offlineMessages[data.to].push(data);
            if (offlineMessages[data.to].length > 100) offlineMessages[data.to].shift();
        }
    });

    socket.on('edit_message', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('message_edited', data);
    });

    socket.on('delete_message', (data) => {
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('message_deleted', data);
    });

    socket.on('mark_read', (data) => {
        if (users[currentNickname]?.hideReadReceipts) return; // Приватность
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('messages_read', { by: currentNickname });
    });

    socket.on('file_chunk', (data) => {
        if (users[data.to]?.blockedUsers?.includes(currentNickname)) return;
        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) {
            io.to(recipientSocketId).emit('file_chunk', { 
                from: currentNickname, chunk: data.chunk, filename: data.filename, filetype: data.filetype, isLast: data.isLast 
            });
        }
    });

    socket.on('call-request', (data) => {
        if (users[data.to]?.blockedUsers?.includes(currentNickname)) return socket.emit('call-declined', { to: currentNickname, reason: 'blocked' });
        if (users[data.to]?.rejectCalls) return socket.emit('call-declined', { to: currentNickname, reason: 'busy' });

        const recipientSocketId = onlineUsers[data.to];
        if (recipientSocketId) io.to(recipientSocketId).emit('call-request', data);
        else socket.emit('call-error', { message: "Абонент не в сети" });
    });

    socket.on('call-accepted', (data) => { const r = onlineUsers[data.to]; if (r) io.to(r).emit('call-accepted', data); });
    socket.on('call-declined', (data) => { const r = onlineUsers[data.to]; if (r) io.to(r).emit('call-declined', data); });
    socket.on('ice-candidate', (data) => { const r = onlineUsers[data.to]; if (r) io.to(r).emit('ice-candidate', data); });
    socket.on('call-ended', (data) => { const r = onlineUsers[data.to]; if (r) io.to(r).emit('call-ended', data); });

    socket.on('disconnect', () => {
        if (currentNickname && onlineUsers[currentNickname] === socket.id) {
            delete onlineUsers[currentNickname];
            userLastSeen[currentNickname] = Date.now(); // Запоминаем время выхода
            io.emit('online_users', Object.keys(onlineUsers));
            io.emit('user_status', { nick: currentNickname, status: 'offline', lastSeen: userLastSeen[currentNickname] });
        }
    });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`🔥 Сервер запущен на порту ${PORT}`));
