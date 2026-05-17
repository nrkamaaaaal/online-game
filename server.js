const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({ server });

app.use(express.static(path.join(__dirname, 'public')));

// ── Game state ──────────────────────────────────────────────
let gameState = {
  phase: 'lobby',   // lobby | countdown | racing | results
  phrase: '',
  level: 'A',
  lang: 'ru',
  players: {},      // id -> { name, progress, wpm, finished, finishTime, color }
  startTime: null,
  hostId: null,
};

const COLORS = ['#C38EB4','#86A8CF','#7ecba6','#f0a080','#a8c8e8','#e8a8c4','#b0d080','#d4a0e0'];
let colorIdx = 0;
let leaderboard = []; // persists across races

function broadcast(msg) {
  const data = JSON.stringify(msg);
  wss.clients.forEach(c => { if (c.readyState === WebSocket.OPEN) c.send(data); });
}

function send(ws, msg) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

function getPublicState() {
  return {
    phase: gameState.phase,
    phrase: gameState.phrase,
    level: gameState.level,
    lang: gameState.lang,
    players: gameState.players,
    startTime: gameState.startTime,
    leaderboard: leaderboard.slice(0, 20),
  };
}

function checkAllFinished() {
  const pList = Object.values(gameState.players);
  if (pList.length === 0) return false;
  return pList.every(p => p.finished);
}

wss.on('connection', (ws) => {
  let myId = null;

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    switch (msg.type) {

      case 'join': {
        myId = 'p_' + Date.now() + '_' + Math.random().toString(36).slice(2,6);
        const color = COLORS[colorIdx % COLORS.length];
        colorIdx++;
        gameState.players[myId] = {
          name: msg.name.slice(0, 20),
          progress: 0,
          wpm: 0,
          finished: false,
          finishTime: null,
          color,
        };
        if (!gameState.hostId) gameState.hostId = myId;
        ws.myId = myId;
        send(ws, { type: 'welcome', id: myId, isHost: gameState.hostId === myId });
        broadcast({ type: 'state', state: getPublicState() });
        break;
      }

      case 'setPhrase': {
        if (myId !== gameState.hostId) return;
        if (gameState.phase !== 'lobby') return;
        gameState.phrase = msg.phrase.slice(0, 500);
        gameState.level = msg.level || 'A';
        gameState.lang = msg.lang || 'ru';
        broadcast({ type: 'state', state: getPublicState() });
        break;
      }

      case 'startRace': {
        if (myId !== gameState.hostId) return;
        if (gameState.phase !== 'lobby') return;
        if (!gameState.phrase) return;
        const pList = Object.values(gameState.players);
        if (pList.length < 1) return;

        // Reset progress
        Object.keys(gameState.players).forEach(id => {
          gameState.players[id].progress = 0;
          gameState.players[id].wpm = 0;
          gameState.players[id].finished = false;
          gameState.players[id].finishTime = null;
        });

        gameState.phase = 'countdown';
        broadcast({ type: 'state', state: getPublicState() });

        // 3-second countdown then start
        let count = 3;
        broadcast({ type: 'countdown', count });
        const timer = setInterval(() => {
          count--;
          if (count > 0) {
            broadcast({ type: 'countdown', count });
          } else {
            clearInterval(timer);
            gameState.phase = 'racing';
            gameState.startTime = Date.now();
            broadcast({ type: 'state', state: getPublicState() });
          }
        }, 1000);
        break;
      }

      case 'progress': {
        if (!myId || !gameState.players[myId]) return;
        if (gameState.phase !== 'racing') return;
        const p = gameState.players[myId];
        if (p.finished) return;

        p.progress = Math.max(0, Math.min(1, msg.progress));

        // calculate live WPM
        const elapsed = (Date.now() - gameState.startTime) / 1000 / 60;
        if (elapsed > 0) {
          const charsTyped = Math.floor(msg.progress * gameState.phrase.length);
          const wordsTyped = charsTyped / 5;
          p.wpm = Math.round(wordsTyped / elapsed);
        }

        if (msg.finished) {
          p.finished = true;
          p.progress = 1;
          p.finishTime = Date.now() - gameState.startTime;
          const wordCount = gameState.phrase.trim().split(/\s+/).length;
          p.wpm = Math.round((wordCount / (p.finishTime / 1000)) * 60);

          // Save to leaderboard
          leaderboard.push({
            name: p.name,
            time: p.finishTime,
            wpm: p.wpm,
            level: gameState.level,
            lang: gameState.lang,
            date: new Date().toLocaleDateString('ru-RU'),
          });
          leaderboard.sort((a, b) => a.time - b.time);
          leaderboard = leaderboard.slice(0, 50);
        }

        broadcast({ type: 'progressUpdate', players: gameState.players });

        if (checkAllFinished()) {
          setTimeout(() => {
            gameState.phase = 'results';
            broadcast({ type: 'state', state: getPublicState() });
          }, 1500);
        }
        break;
      }

      case 'backToLobby': {
        if (myId !== gameState.hostId) return;
        gameState.phase = 'lobby';
        gameState.phrase = '';
        Object.keys(gameState.players).forEach(id => {
          gameState.players[id].progress = 0;
          gameState.players[id].wpm = 0;
          gameState.players[id].finished = false;
          gameState.players[id].finishTime = null;
        });
        broadcast({ type: 'state', state: getPublicState() });
        break;
      }
    }
  });

  ws.on('close', () => {
    if (myId && gameState.players[myId]) {
      delete gameState.players[myId];
      if (gameState.hostId === myId) {
        const ids = Object.keys(gameState.players);
        gameState.hostId = ids.length > 0 ? ids[0] : null;
        if (gameState.hostId) {
          broadcast({ type: 'newHost', id: gameState.hostId });
        }
      }
      broadcast({ type: 'state', state: getPublicState() });
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Клавагонка запущена на порту ${PORT}`));
