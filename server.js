const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static('public'));

let players = {};
let gameState = 'WAITING'; // WAITING 또는 PLAYING
let hostId = null;

// 상대방 무작위 타겟 선정 함수
function getRandomTarget(attackerId) {
    const availableTargets = Object.keys(players).filter(id => id !== attackerId && players[id].isAlive);
    if (availableTargets.length === 0) return null;
    return availableTargets[Math.floor(Math.random() * availableTargets.length)];
}

// 모든 생존자의 타겟 시스템 동기화
function updateAllTargets() {
    for (let id in players) {
        if (!players[id].isAlive) continue;
        let currentTarget = players[id].target;
        if (!currentTarget || !players[currentTarget] || !players[currentTarget].isAlive) {
            players[id].target = getRandomTarget(id);
            const targetNickname = players[id].target ? players[players[id].target].nickname : null;
            io.to(id).emit('target_updated', { id: players[id].target, nickname: targetNickname });
        }
    }
}

// 최후의 1인 우승 검사 코드
function checkGameEnd() {
    if (gameState !== 'PLAYING') return;
    
    const totalPlayers = Object.keys(players).length;
    const alivePlayers = Object.values(players).filter(p => p.isAlive);
    
    // 2명 이상일 때 1명만 남거나, 1인 연습 모드에서 사망 시 대기실로 이동
    if ((totalPlayers > 1 && alivePlayers.length <= 1) || (totalPlayers === 1 && alivePlayers.length === 0)) {
        gameState = 'WAITING';
        const winner = alivePlayers.length === 1 ? alivePlayers[0].nickname : "없음";
        
        io.emit('game_ended', winner);
        console.log(`[게임 종료] 우승자: ${winner}`);
    }
}

io.on('connection', (socket) => {
    console.log(`[접속] 유저 연결됨: ${socket.id}`);
    
    // 닉네임 등록 및 대기실 입장
    socket.on('join_lobby', (nickname) => {
        const isFirstPlayer = Object.keys(players).length === 0;
        if (isFirstPlayer) hostId = socket.id;

        players[socket.id] = { 
            id: socket.id, 
            nickname: nickname || `User_${socket.id.substring(0,4)}`, 
            isHost: isFirstPlayer,
            isAlive: false, // 대기 상태
            target: null, board: null, koCount: 0, lastAttacker: null 
        };

        console.log(`[입장] ${players[socket.id].nickname} (방장 여부: ${isFirstPlayer})`);
        socket.emit('joined', { isHost: isFirstPlayer, gameState: gameState });
        io.emit('update_minimaps', players);
    });

    // 호스트가 게임 시작을 눌렀을 때
    socket.on('start_game', () => {
        if (socket.id === hostId && gameState === 'WAITING') {
            gameState = 'PLAYING';
            console.log(`[시작] 배틀로얄 매치가 시작되었습니다!`);
            
            for (let id in players) {
                players[id].isAlive = true;
                players[id].koCount = 0;
                players[id].target = null;
                players[id].board = null;
                players[id].lastAttacker = null;
            }
            updateAllTargets();
            io.emit('game_started');
        }
    });

    // 핀포인트 쓰레기 블록 전송 처리
    socket.on('send_attack', (lines) => {
        if (!players[socket.id]) return;
        const targetId = players[socket.id].target;
        if (targetId && players[targetId] && players[targetId].isAlive) {
            players[targetId].lastAttacker = socket.id;
            io.to(targetId).emit('receive_garbage', lines);
        }
    });

    // 플레이어 탈락(블록이 천장에 닿음) 처리
    socket.on('game_over', () => {
        if (players[socket.id] && players[socket.id].isAlive) {
            players[socket.id].isAlive = false;
            players[socket.id].board = null; 

            const killerId = players[socket.id].lastAttacker;
            if (killerId && players[killerId] && players[killerId].isAlive) {
                // 처치 점수 강탈 규칙 적용 (1점 + 적이 가졌던 뱃지 점수)
                players[killerId].koCount += (1 + players[socket.id].koCount);
                io.to(killerId).emit('ko_earned', players[killerId].koCount);
            }

            updateAllTargets();
            checkGameEnd();
        }
    });

    // 실시간 미니맵 데이터 갱신
    socket.on('board_update', (compressedBoard) => {
        if (players[socket.id]) players[socket.id].board = compressedBoard;
    });

    // 접속 종료 시 처리 및 방장 권한 위임
    socket.on('disconnect', () => {
        if (!players[socket.id]) return;
        const wasHost = players[socket.id].isHost;
        delete players[socket.id];
        
        const remaining = Object.keys(players);
        if (wasHost && remaining.length > 0) {
            hostId = remaining[0];
            players[hostId].isHost = true;
            io.to(hostId).emit('host_assigned');
        } else if (remaining.length === 0) {
            hostId = null;
            gameState = 'WAITING';
        }

        updateAllTargets();
        checkGameEnd();
    });
});

// 0.5초마다 모든 클라이언트에게 미니맵 동기화 브로드캐스트 (최적화)
setInterval(() => {
    io.emit('update_minimaps', players);
}, 500);

// 서버가 배정해주는 포트(process.env.PORT)를 쓰고, 없으면 3000번을 씁니다.
const PORT = process.env.PORT || 3000;

server.listen(PORT, () => {
    console.log(`서버가 포트 ${PORT} 에서 성공적으로 실행 중입니다.`);
});