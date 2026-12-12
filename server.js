const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
    cors: {
        origin: "*",
        methods: ["GET", "POST"]
    }
});

// public 폴더 내의 정적 파일(index.html 등) 제공
app.use(express.static(path.join(__dirname, 'public')));

// ==========================================
// 게임 서버 전역 상태 변수
// ==========================================
let players = {};          // 접속 중인 모든 플레이어 정보 저장
let hostId = null;         // 현재 방장(호스트)의 소켓 ID
let gameState = 'WAITING'; // 게임 상태: 'WAITING'(대기실) 또는 'PLAYING'(게임 중)
let isSoloMode = false;    // 1인 혼자 연습/테스트 모드 여부
let eliminatedOrder = [];  // 라운드 중 탈락한 순서 기록 (먼저 탈락한 순)

// 빈 10x20 테트리스 보드 생성 헬퍼 함수
function createEmptyBoard() {
    return Array.from({ length: 20 }, () => Array(10).fill(0));
}

// ==========================================
// 타겟팅, 순위 산출 및 승패 판정 핵심 로직
// ==========================================

/**
 * 특정 플레이어에게 생존 중인 다른 플레이어 중 1명을 무작위 타겟으로 배정
 */
function assignRandomTarget(playerId, excludeCurrent = false) {
    const me = players[playerId];
    if (!me || !me.isAlive) return;

    // 나를 제외한 살아있는 플레이어 목록 필터링
    const aliveOpponents = Object.keys(players).filter(
        id => id !== playerId && players[id].isAlive
    );

    if (aliveOpponents.length === 0) {
        me.targetId = null;
        io.to(playerId).emit('target_updated', { id: null, nickname: null });
        return;
    }

    // 타겟 변경 버튼 사용 시, 생존자가 2명 이상이면 기존 타겟 제외
    let candidates = aliveOpponents;
    if (excludeCurrent && aliveOpponents.length > 1 && me.targetId) {
        candidates = aliveOpponents.filter(id => id !== me.targetId);
    }

    const newTargetId = candidates[Math.floor(Math.random() * candidates.length)];
    me.targetId = newTargetId;

    io.to(playerId).emit('target_updated', {
        id: newTargetId,
        nickname: players[newTargetId].nickname
    });
}

/**
 * 탈락하거나 퇴장한 플레이어를 노리고 있던 사람들의 타겟을 재설정
 */
function reassignTargetsForDeadPlayer(deadId) {
    for (const id of Object.keys(players)) {
        if (players[id].isAlive && players[id].targetId === deadId) {
            assignRandomTarget(id, false);
        }
    }
}

/**
 * 탈락하거나 퇴장한 플레이어의 순위 기록
 */
function recordElimination(playerId, fallbackPlayer = null) {
    const p = players[playerId] || fallbackPlayer;
    if (!p || !p.inMatch) return;
    if (eliminatedOrder.some(item => item.id === playerId)) return;

    eliminatedOrder.push({
        id: playerId,
        nickname: p.nickname,
        koCount: p.koCount || 0
    });
}

/**
 * 최종 순위표 생성 (1~3등 시상대용 상위 3명 추출)
 */
function buildFinalRankings(winnerId = null) {
    const ordered = [];

    if (winnerId && players[winnerId]) {
        ordered.push({
            id: winnerId,
            nickname: players[winnerId].nickname,
            koCount: players[winnerId].koCount || 0
        });
    }

    // 가장 늦게 탈락한 사람부터 상위 순위로 배치
    const reversedEliminated = [...eliminatedOrder].reverse();
    for (const item of reversedEliminated) {
        if (item.id !== winnerId) {
            ordered.push(item);
        }
    }

    return ordered.slice(0, 3).map((item, index) => ({
        rank: index + 1,
        id: item.id,
        nickname: item.nickname,
        koCount: item.koCount
    }));
}

/**
 * 최후의 1인 우승자가 결정되었는지 확인하고 게임 종료 처리
 */
function checkWinCondition() {
    if (gameState !== 'PLAYING') return;

    const aliveIds = Object.keys(players).filter(id => players[id].isAlive);

    // 1인 테스트 모드일 때는 본인이 탈락(0명 생존)해야 게임 종료
    if (isSoloMode) {
        if (aliveIds.length === 0) {
            gameState = 'WAITING';
            isSoloMode = false;
            const soloPlayer = Object.values(players)[0];
            const name = soloPlayer ? soloPlayer.nickname : '플레이어';
            const rankings = buildFinalRankings(null);
            for (const id of Object.keys(players)) players[id].inMatch = false;

            io.emit('game_ended', {
                winnerNickname: `${name} (연습 종료)`,
                rankings
            });
        }
        return;
    }

    // 멀티플레이 모드: 생존자가 1명 이하가 되면 즉시 게임 종료
    if (aliveIds.length <= 1) {
        gameState = 'WAITING';
        let winnerNickname = '무승부';
        let winnerId = null;

        if (aliveIds.length === 1) {
            winnerId = aliveIds[0];
            const winner = players[winnerId];
            winnerNickname = winner.nickname;
            winner.isAlive = false;
        }

        const rankings = buildFinalRankings(winnerId);
        for (const id of Object.keys(players)) players[id].inMatch = false;

        io.emit('game_ended', {
            winnerNickname,
            rankings
        });
    }
}

// ==========================================
// 클라이언트 소켓 통신 이벤트 처리
// ==========================================
io.on('connection', (socket) => {
    console.log(`[접속] 유저 연결됨: ${socket.id}`);

    // 1. 대기실 입장 (닉네임 등록)
    socket.on('join_lobby', (nickname) => {
        const cleanNickname = (nickname || '').toString().trim().slice(0, 8) || `Player_${socket.id.slice(0, 4)}`;

        // 방에 아무도 없거나 기존 방장이 나갔다면 이 유저를 방장으로 지정
        if (!hostId || !players[hostId]) {
            hostId = socket.id;
        }

        players[socket.id] = {
            id: socket.id,
            nickname: cleanNickname,
            board: createEmptyBoard(),
            isAlive: false,
            inMatch: false,
            koCount: 0,
            targetId: null,
            lastAttackerId: null,
            lastTargetChange: 0
        };

        // 입장한 본인에게 방장 여부와 현재 게임 상태 전달
        socket.emit('joined', {
            isHost: socket.id === hostId,
            gameState: gameState
        });

        io.emit('update_minimaps', players);
        console.log(`[입장] ${cleanNickname} (방장: ${socket.id === hostId})`);
    });

    // 2. 방장의 게임 시작 요청
    socket.on('start_game', () => {
        if (socket.id !== hostId || gameState !== 'WAITING') return;

        const playerIds = Object.keys(players);
        if (playerIds.length === 0) return;

        gameState = 'PLAYING';
        isSoloMode = (playerIds.length === 1); // 혼자 시작하면 연습 모드로 동작
        eliminatedOrder = [];

        // 모든 플레이어 상태 초기화
        for (const id of playerIds) {
            players[id].isAlive = true;
            players[id].inMatch = true;
            players[id].koCount = 0;
            players[id].board = createEmptyBoard();
            players[id].targetId = null;
            players[id].lastAttackerId = null;
            players[id].lastTargetChange = 0;
        }

        // 모든 플레이어에게 똑같은 블록 순서를 제공하기 위한 랜덤 시드 생성
        const matchSeed = Math.floor(Math.random() * 1000000) + 1;

        // 전원에게 게임 시작 신호 및 시드 전송
        io.emit('game_started', matchSeed);

        // 각 플레이어에게 초기 타겟 배정
        for (const id of playerIds) {
            assignRandomTarget(id, false);
        }

        io.emit('update_minimaps', players);
        console.log(`[게임 시작] 참여 인원: ${playerIds.length}명 / 시드: ${matchSeed}`);
    });

    // 3. 랜덤 타겟 변경 버튼 요청 (3초 쿨타임 적용)
    socket.on('change_target', () => {
        const me = players[socket.id];
        if (gameState !== 'PLAYING' || !me || !me.isAlive) return;

        const now = Date.now();
        // 네트워크 지연을 감안하여 2.8초(2800ms) 이상 지났을 때만 허용
        if (now - me.lastTargetChange < 2800) return;

        me.lastTargetChange = now;
        assignRandomTarget(socket.id, true);
    });

    // 4. 보드 상태 동기화 (미니맵용)
    socket.on('board_update', (compressedBoard) => {
        const me = players[socket.id];
        if (me && Array.isArray(compressedBoard)) {
            me.board = compressedBoard;
        }
    });

    // 5. 공격(쓰레기 블록) 전송
    socket.on('send_attack', (lines) => {
        const me = players[socket.id];
        const attackLines = Number(lines);

        if (gameState !== 'PLAYING' || !me || !me.isAlive || attackLines <= 0) return;

        // 현재 타겟이 없거나 이미 탈락했다면 새 타겟을 먼저 배정
        if (!me.targetId || !players[me.targetId] || !players[me.targetId].isAlive) {
            assignRandomTarget(socket.id, false);
        }

        const target = players[me.targetId];
        if (target && target.isAlive) {
            target.lastAttackerId = socket.id; // K.O. 판정을 위해 마지막 공격자 기록
            io.to(target.id).emit('receive_garbage', attackLines);

            // 4줄 이상 강력한 공격 시 상단 중앙 전투 로그 전파
            if (attackLines >= 4) {
                io.emit('battle_log', {
                    type: 'HEAVY_ATTACK',
                    attacker: me.nickname,
                    attackerId: socket.id,
                    target: target.nickname,
                    targetId: target.id,
                    lines: attackLines
                });
            }
        }
    });

    // 6. 플레이어 탈락 (Block Out 또는 Top Out)
    socket.on('game_over', () => {
        const me = players[socket.id];
        if (gameState !== 'PLAYING' || !me || !me.isAlive) return;

        me.isAlive = false;
        console.log(`[탈락] ${me.nickname}`);

        // 나에게 마지막으로 공격을 보낸 사람이 존재하면 K.O. 점수 부여 및 전투 로그 전송
        if (me.lastAttackerId && players[me.lastAttackerId] && me.lastAttackerId !== socket.id) {
            const killer = players[me.lastAttackerId];
            killer.koCount += 1;
            io.to(killer.id).emit('ko_earned', killer.koCount);

            io.emit('battle_log', {
                type: 'KO',
                killer: killer.nickname,
                killerId: killer.id,
                victim: me.nickname,
                victimId: socket.id,
                koCount: killer.koCount
            });
        } else {
            io.emit('battle_log', {
                type: 'ELIMINATED',
                victim: me.nickname,
                victimId: socket.id
            });
        }

        // 탈락 순위 기록
        recordElimination(socket.id);

        // 나를 타겟으로 삼고 있던 다른 생존자들의 타겟 재지정
        reassignTargetsForDeadPlayer(socket.id);

        io.emit('update_minimaps', players);
        checkWinCondition();
    });

    // 7. 연결 종료 처리
    socket.on('disconnect', () => {
        const leavingPlayer = players[socket.id];
        if (leavingPlayer) {
            console.log(`[퇴장] ${leavingPlayer.nickname} (${socket.id})`);
            if (gameState === 'PLAYING' && leavingPlayer.isAlive && leavingPlayer.inMatch) {
                recordElimination(socket.id, leavingPlayer);
                io.emit('battle_log', {
                    type: 'ELIMINATED',
                    victim: leavingPlayer.nickname,
                    victimId: socket.id
                });
            }
            delete players[socket.id];
        }

        // 나간 사람이 방장이었다면 남은 사람 중 첫 번째 유저에게 방장 위임
        if (socket.id === hostId) {
            const remainingIds = Object.keys(players);
            if (remainingIds.length > 0) {
                hostId = remainingIds[0];
                io.to(hostId).emit('host_assigned');
                console.log(`[방장 위임] 새로운 방장: ${players[hostId].nickname}`);
            } else {
                hostId = null;
                gameState = 'WAITING';
                isSoloMode = false;
            }
        }

        // 게임 중이었다면 타겟 재설정 및 승리 조건 검사
        if (gameState === 'PLAYING') {
            reassignTargetsForDeadPlayer(socket.id);
            checkWinCondition();
        }

        io.emit('update_minimaps', players);
    });
});

// ==========================================
// 주기적 미니맵 동기화 (0.5초마다 전파)
// ==========================================
setInterval(() => {
    if (Object.keys(players).length > 0) {
        io.emit('update_minimaps', players);
    }
}, 500);

// Render 등 클라우드 환경의 동적 포트 지원
const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
    console.log(`=================================================`);
    console.log(`🚀 테트리스 배틀로얄 서버 실행 중: http://localhost:${PORT}`);
    console.log(`=================================================`);
});