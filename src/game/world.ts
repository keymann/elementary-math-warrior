/**
 * 전투 루프 + 타임라인 (Phase 2~4).
 *
 * 시간이 멈추는 두 경우를 구분한다.
 *  - `loop.setPaused()` : 퀴즈·카드 오버레이가 떠 있을 때. 시뮬레이션 자체가 멈춘다.
 *  - `timeFrozen`       : 보스전. 적도 움직이고 전투도 계속되지만 **타이머만** 멈춘다.
 *
 * 보스를 잡는 데 걸린 시간이 생존 시간에서 깎이면 "보스를 피해 도망치기"가
 * 최적 전략이 되어 버린다. 원작 블랙박스 측정에서 확인한 규칙이다.
 */
import { Pool } from '../core/pool';
import { SpatialGrid } from '../core/spatial';
import { makeRng, randRange, type Rng } from '../core/rng';
import type { Vec2 } from '../core/input';
import { BALANCE as B } from './balance';
import { ENEMY_KINDS, type EnemyKind, type EnemyKindId } from './enemies';
import { hpScale, pickKind, spawnRate } from './waves';
import { makeProjectilePool, nextPid, stepProjectile, type Projectile } from './projectiles';
import { computeStats, type PassiveId, type Stats } from './stats';
import { STARTER_WEAPONS, WEAPON_BY_ID, type FireContext, type WeaponId } from './weapons';
import { rollUpgrades, type Upgrade } from './upgrades';
import { findEvolutions, type Evolution } from './evolution';
import { Director, type TimelineEvent } from './director';
import { BOSSES, HIDDEN_ACCURACY, makeBoss, type Boss, type BossKindId } from './boss';
import { makePickupPool, type Pickup, type PickupKind } from './pickups';
import { BOSS_ATTACKS, makeBossShotPool, type BossShot, type BossShotKind, type Shockwave } from './bossattacks';
import { biomeAt, roundAt } from '../render/terrain';

export type Enemy = {
  alive: boolean;
  kind: number; // ENEMY_KINDS 인덱스
  x: number;
  y: number;
  px: number;
  py: number;
  hp: number;
  maxHp: number;
  /** 넉백 속도 — 매 프레임 감쇠 */
  kx: number;
  ky: number;
  flash: number;
  /** 피격 반동 잔여 시간(초). flash 보다 길게 남아 움찔하는 동작이 보인다 */
  hurt: number;
  /** 이동 거리 누적 — 애니메이션 위상. 걸을 때만 모션이 돈다 */
  anim: number;
  lastPid: number;
  lastHitAt: number;
  /* ── 아래는 특수 적(고양이) 전용 AI 상태. 일반 적은 쓰지 않는다 ── */
  /** 맴도는 방향 (+1 시계 / -1 반시계) */
  spin: number;
  /** 상태 타이머 — 방향 전환·대시 지속에 쓴다 */
  aiT: number;
  /** 남은 대시 시간(초). 0보다 크면 도망 중 */
  dash: number;
  /** 대시 후 숨 고르는 시간 */
  rest: number;
  /** 개체별 위상 — 무리가 한 몸처럼 움직이지 않게 한다 */
  seed: number;
};

export type Gem = {
  alive: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
  xp: number;
  /** 한 번 끌리기 시작했는가. true 가 되면 자석 범위를 벗어나도 끝까지 따라온다 */
  homing: boolean;
  /** 목표 속력 — 끌리는 동안 서서히 붙는다 */
  speed: number;
};

/** 점 P 와 선분 AB 사이의 최단 거리 제곱 — 보석의 이동 궤적 판정에 쓴다 */
function segDist2(ax: number, ay: number, bx: number, by: number, px: number, py: number) {
  const vx = bx - ax;
  const vy = by - ay;
  const len2 = vx * vx + vy * vy;
  let t = len2 > 0 ? ((px - ax) * vx + (py - ay) * vy) / len2 : 0;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  const cx = ax + vx * t - px;
  const cy = ay + vy * t - py;
  return cx * cx + cy * cy;
}

export type Player = {
  x: number;
  y: number;
  px: number;
  py: number;
  /** 실제 속도 — 지형에 따라 관성이 붙는다(눈밭은 미끄럽다) */
  vx: number;
  vy: number;
  hp: number;
  maxHp: number;
  invuln: number;
  level: number;
  xp: number;
  xpNext: number;
  /** 피격 반동 잔여 시간(초) — 0보다 크면 비틀거린다 */
  hurtT: number;
  /** 밀려난 방향(단위 벡터) */
  hurtDx: number;
  hurtDy: number;
};

export type RunEvent =
  | { type: 'levelup'; level: number }
  | { type: 'awaken'; evolution: Evolution }
  /** 미믹 처치 → 보너스 문제 */
  | { type: 'bonus' }
  /**
   * 특수 몬스터(미믹·고양이) 처치 — 사망 연출용.
   * 일반 적은 한 판에 수천 마리가 죽으므로 이벤트를 내보내지 않는다.
   * 드물게 등장하는 특수 몬스터만 알려서 연출 비용을 감당 가능하게 둔다.
   */
  | { type: 'specialdown'; kind: 'mimic' | 'cat'; x: number; y: number; facing: number }
  /** 초월 수련 — 특별 문제 3개 */
  | { type: 'trial' }
  | { type: 'transcend' }
  | { type: 'boss'; id: BossKindId; name: string; drainLabel?: string }
  | { type: 'bossdown'; id: BossKindId }
  /** 중간보스를 제한 시간 안에 못 잡아 물러남 */
  | { type: 'bossflee'; id: BossKindId }
  /** 최종보스 방어막 — 문제를 맞혀야 깨진다 */
  | { type: 'shield' }
  /** 히든 보스 등장 */
  | { type: 'hidden' }
  | { type: 'pickup'; kind: PickupKind }
  | { type: 'gameover'; reason: 'dead' | 'cleared' };

/** 적 피격 반동 지속(초). 번쩍임(0.12)보다 길어야 동작이 눈에 남는다 */
export const HURT_TIME = 0.28;

const kindIndex = (id: EnemyKindId) => ENEMY_KINDS.findIndex((k) => k.id === id);
const maxEnemyRadius = Math.max(...ENEMY_KINDS.map((k) => k.radius));

export class World {
  readonly enemies: Pool<Enemy>;
  readonly projectiles: Pool<Projectile>;
  readonly gems: Pool<Gem>;
  readonly pickups: Pool<Pickup>;
  /** 보스가 쏘는 탄 — 플레이어 투사체와 완전히 분리한다 */
  readonly bossShots: Pool<BossShot> = makeBossShotPool();
  /** 보스 주변으로 퍼지는 광역 충격파 (한 번에 하나) */
  readonly shockwave: Shockwave = {
    active: false, x: 0, y: 0, r: 0, maxR: 0, speed: 0, damage: 0, hitPlayer: false, telegraph: 0,
  };
  /** 다음 원거리 공격·충격파까지 남은 시간 */
  private shotCd = 0;
  private shockCd = 0;
  private patternIdx = 0;
  readonly grid = new SpatialGrid(B.world.cellSize);
  readonly player: Player;
  readonly boss: Boss = makeBoss();

  readonly weapons = new Map<WeaponId, number>();
  readonly passives = new Map<PassiveId, number>();
  private cooldowns = new Map<WeaponId, number>();
  stats: Stats;

  time = 0;
  kills = 0;
  over: null | 'dead' | 'cleared' = null;
  shakeRequest = 0;
  pendingLevelUps = 0;
  /** 보스전 중에는 타이머만 멈춘다 (전투는 계속) */
  timeFrozen = false;
  /**
   * 보스전 울타리 — 보스가 나오면 무대가 닫힌다.
   * 없으면 반대편으로 계속 달아나는 것이 최적해가 되어 보스전이 성립하지 않는다.
   */
  readonly arena = { active: false, x: 0, y: 0, radius: B.boss.arenaRadius };
  /** 보스전 경과 시간 — 교착 방지용 */
  private bossElapsed = 0;
  /**
   * 히든 보스 개방 조건 — 바깥(main)이 정답률을 넘겨준다.
   * 문제를 잘 푼 학생에게 더 큰 무대를 주는 것이 이 게임의 방향이다.
   */
  accuracyProvider: (() => number | null) | null = null;
  transcended = false;

  private director = new Director();
  private spawnAcc = 0;
  private rng: Rng;
  private listeners: ((e: RunEvent) => void)[] = [];
  private transcendBonus = { power: 1, rate: 1 };
  private trialBonus = 0;

  stressTarget = 0;

  /**
   * 발사·타격 누적 횟수.
   *
   * 효과음을 이벤트로 흘리면 초당 수십 건이 되어 리스너 호출만으로 부담이고,
   * 시뮬레이터(Node)에도 쓸모없는 이벤트가 쌓인다. 바깥이 프레임마다 **차이만**
   * 보고 소리를 내도록 카운터로 노출한다.
   */
  shotsFired = 0;
  hitsLanded = 0;
  /** 레벨업 누계 — 몇 번째마다 문제를 낼지 판단한다 */
  private levelUpsTotal = 0;

  constructor(seed = 1, starter: WeaponId = STARTER_WEAPONS[0]) {
    this.rng = makeRng(seed);
    this.enemies = new Pool<Enemy>(
      () => ({
        alive: false,
        kind: 0,
        x: 0,
        y: 0,
        px: 0,
        py: 0,
        hp: 1,
        maxHp: 1,
        kx: 0,
        ky: 0,
        flash: 0,
        hurt: 0,
        anim: 0,
        lastPid: 0,
        lastHitAt: -99,
        spin: 1,
        aiT: 0,
        dash: 0,
        rest: 0,
        seed: 0,
      }),
      256,
    );
    this.projectiles = makeProjectilePool();
    this.gems = new Pool<Gem>(
      () => ({ alive: false, x: 0, y: 0, vx: 0, vy: 0, xp: 1, homing: false, speed: 0 }),
      256,
    );
    this.pickups = makePickupPool();

    this.weapons.set(starter, 1);
    this.cooldowns.set(starter, 0);
    this.stats = this.recomputeStats();

    this.player = {
      x: 0,
      y: 0,
      px: 0,
      py: 0,
      vx: 0,
      vy: 0,
      hp: B.player.maxHp,
      maxHp: B.player.maxHp,
      invuln: 0,
      level: 1,
      xp: 0,
      xpNext: B.level.xpToNext(1),
      hurtT: 0,
      hurtDx: 0,
      hurtDy: 0,
    };
  }

  on(fn: (e: RunEvent) => void) {
    this.listeners.push(fn);
  }
  private emit(e: RunEvent) {
    for (const fn of this.listeners) fn(e);
  }

  private recomputeStats(): Stats {
    const s = computeStats(this.passives);
    s.power *= this.transcendBonus.power;
    s.rate *= this.transcendBonus.rate;
    return s;
  }

  /* ─────────────────────────── 메인 업데이트 ─────────────────────────── */

  update(dt: number, axis: Vec2) {
    if (this.over) return;

    // 보스전 동안에는 타이머만 멈춘다
    if (!this.timeFrozen) {
      this.time += dt;
      for (const e of this.director.step(this.time)) this.handleCue(e);
    }

    this.movePlayer(dt, axis);
    this.spawn(dt);

    this.grid.clear();
    this.enemies.forEach((e, i) => this.grid.insert(i, e.x, e.y));

    this.fireWeapons(dt);
    this.stepProjectiles(dt);
    this.stepEnemies(dt);
    this.stepBoss(dt);
    this.checkBossStall(dt);
    this.stepBossShots(dt);
    this.stepShockwave(dt);
    this.stepGems(dt);
    this.stepPickups(dt);

    this.bossShots.compact();
    this.projectiles.compact();
    this.enemies.compact();
    this.gems.compact();
    this.pickups.compact();
  }

  private handleCue(e: TimelineEvent) {
    switch (e.type) {
      case 'boss':
        this.spawnBoss(e.id);
        break;
      case 'trial':
        this.emit({ type: 'trial' });
        break;
      case 'transcend':
        this.transcend();
        break;
      case 'star':
        this.spawnSpecial('mimic');
        break;
      case 'cat':
        this.spawnSpecial('cat');
        break;
    }
  }

  /** 현재 지형의 효과 */
  get biomeMod() {
    return B.biome[biomeAt(this.time)] ?? B.biome.forest;
  }

  /** 현재 라운드의 난이도 계단 — 지형 전환과 같은 경계에서 오른다 */
  get roundMod() {
    return B.round[roundAt(this.time)] ?? B.round[0];
  }

  private movePlayer(dt: number, axis: Vec2) {
    const p = this.player;
    p.px = p.x;
    p.py = p.y;

    const mod = this.biomeMod;
    const sp = B.player.speed * this.stats.moveSpeed * mod.player;
    // 목표 속도로 서서히 붙는다. accel 이 크면 즉각 반응(기본), 작으면 미끄러진다(눈밭)
    const k = 1 - Math.exp(-mod.accel * dt);
    p.vx += (axis.x * sp - p.vx) * k;
    p.vy += (axis.y * sp - p.vy) * k;
    p.x += p.vx * dt;
    p.y += p.vy * dt;

    // 울타리 — 밖으로 나가려 하면 안쪽으로 되민다.
    // 딱딱하게 자르면 벽에 붙어 비비게 되므로 바깥 방향 속도만 죽이고 밀어 넣는다
    if (this.arena.active) {
      const ax = p.x - this.arena.x;
      const ay = p.y - this.arena.y;
      const ad = Math.hypot(ax, ay);
      const lim = this.arena.radius - B.player.radius;
      if (ad > lim) {
        const nx = ax / (ad || 1);
        const ny = ay / (ad || 1);
        p.x = this.arena.x + nx * lim;
        p.y = this.arena.y + ny * lim;
        const out = p.vx * nx + p.vy * ny; // 바깥으로 향하는 속도 성분
        if (out > 0) {
          p.vx -= nx * out;
          p.vy -= ny * out;
        }
        p.vx -= nx * B.boss.arenaPush * dt;
        p.vy -= ny * B.boss.arenaPush * dt;
      }
    }

    if (p.invuln > 0) p.invuln -= dt;
    if (p.hurtT > 0) p.hurtT = Math.max(0, p.hurtT - dt);
  }

  /* ─────────────────────────── 스폰 ─────────────────────────── */

  private spawn(dt: number) {
    const cap = this.stressTarget || B.spawn.aliveCapAt(this.time);
    if (this.enemies.active >= cap) return;

    if (this.stressTarget) {
      const need = Math.min(this.stressTarget - this.enemies.active, 64);
      for (let i = 0; i < need; i++) this.spawnOne(pickKind(this.time, this.rng));
      return;
    }

    // 보스전 중에는 일반 적을 줄인다 — 보스에 집중할 여지를 준다
    const scale = this.boss.active ? B.boss.spawnScaleDuringBoss : 1;
    this.spawnAcc += spawnRate(this.time) * scale * dt;
    while (this.spawnAcc >= 1 && this.enemies.active < cap) {
      this.spawnAcc -= 1;
      const kind = pickKind(this.time, this.rng);
      const n = Math.min(kind.cluster, cap - this.enemies.active);
      const a = this.rng() * Math.PI * 2;
      const r = randRange(this.rng, B.spawn.ringMin, B.spawn.ringMax);
      for (let i = 0; i < n; i++) this.spawnOne(kind, a, r, i);
    }
  }

  private spawnOne(kind: EnemyKind, angle?: number, dist?: number, jitter = 0) {
    const e = this.enemies.spawn();
    const a = angle ?? this.rng() * Math.PI * 2;
    const r = dist ?? randRange(this.rng, B.spawn.ringMin, B.spawn.ringMax);
    const spread = jitter ? (jitter % 3) * 26 - 26 : 0;
    e.kind = ENEMY_KINDS.indexOf(kind);
    e.x = this.player.x + Math.cos(a) * r + spread;
    e.y = this.player.y + Math.sin(a) * r + (jitter ? Math.floor(jitter / 3) * 26 : 0);
    e.px = e.x;
    e.py = e.y;
    // 시간 배수 위에 라운드 계단을 곱한다 — 지형이 바뀌면 확실히 단단해진다
    e.maxHp = kind.hp * hpScale(this.time, B.enemy.hpScaleSeconds) * this.roundMod.hp;
    e.hp = e.maxHp;
    e.kx = 0;
    e.ky = 0;
    e.flash = 0;
    e.hurt = 0;
    e.anim = 0;
    e.lastPid = 0;
    e.lastHitAt = -99;
    e.spin = this.rng() < 0.5 ? -1 : 1;
    e.aiT = 0;
    e.dash = 0;
    e.rest = 0;
    e.seed = this.rng() * Math.PI * 2;
    return e;
  }

  private spawnSpecial(id: 'mimic' | 'cat') {
    const kind = ENEMY_KINDS[kindIndex(id)];
    // 화면 밖에서 등장하되 너무 멀지 않게 — 놓치면 아깝다는 느낌이 있어야 한다
    this.spawnOne(kind, this.rng() * Math.PI * 2, B.spawn.ringMin * 0.85);
  }

  spawnBoss(id: BossKindId) {
    const def = BOSSES[id];
    const b = this.boss;
    const a = this.rng() * Math.PI * 2;
    b.active = true;
    b.def = def;
    b.x = this.player.x + Math.cos(a) * B.boss.spawnDistance;
    b.y = this.player.y + Math.sin(a) * B.boss.spawnDistance;
    b.px = b.x;
    b.py = b.y;
    b.maxHp = def.hp;
    b.hp = def.hp;
    b.flash = 0;
    b.hurtT = 0;
    b.pendingShields = [...def.shieldAt];
    b.shielded = false;
    b.lastPid = 0;
    b.lastHitAt = -99;
    b.anim = 0;
    b.facing = 1;
    b.breathCd = def.breathEvery * 0.6; // 등장 직후 바로 뿜지는 않는다
    b.breathing = 0;
    b.breathAngle = 0;
    b.drainAcc = 0;
    const atk = BOSS_ATTACKS[id];
    this.shotCd = atk.every * 0.75; // 등장하자마자 쏘지는 않는다
    this.shockCd = atk.shockEvery;
    this.patternIdx = 0;
    this.bossShots.clear();
    this.shockwave.active = false;

    // 울타리를 세운다. 플레이어가 지금 선 자리를 중심으로 삼아
    // 갑자기 벽 바깥에 서 있는 상황이 생기지 않게 한다
    this.arena.active = true;
    this.arena.x = this.player.x;
    this.arena.y = this.player.y;
    this.arena.radius = B.boss.arenaRadius;
    // 보스도 무대 안에 세운다 — 링 밖이면 플레이어가 닿을 수 없다
    const bd = Math.hypot(b.x - this.arena.x, b.y - this.arena.y);
    const lim = this.arena.radius * 0.82;
    if (bd > lim) {
      b.x = this.arena.x + ((b.x - this.arena.x) / bd) * lim;
      b.y = this.arena.y + ((b.y - this.arena.y) / bd) * lim;
      b.px = b.x;
      b.py = b.y;
    }

    /**
     * 잡몹을 즉시 치운다 — 보스전은 **일대일 무대**다.
     *
     * 울타리로 도망을 막아 두고 잡몹까지 남겨 두면, 좁은 원 안에서 수백 마리에
     * 둘러싸여 보스를 볼 새도 없이 죽는다. 보석은 떨어뜨리지 않는다.
     * 200마리 분량의 경험치가 한꺼번에 들어오면 보스전 도중에 레벨이 몇 개씩 올라
     * 문제 오버레이가 연달아 뜬다.
     */
    this.enemies.forEach((e) => {
      e.alive = false;
    });
    this.enemies.compact();

    this.timeFrozen = true; // 보스전 동안 타이머 정지
    this.emit({ type: 'boss', id, name: def.name, drainLabel: def.drain?.label });

    // 최종보스는 등장과 동시에 방어막을 올린다
    this.checkShield();
  }

  /* ─────────────────────────── 무기 ─────────────────────────── */

  private aim(): number | null {
    const p = this.player;
    let bestX = 0;
    let bestY = 0;
    let bestD = Infinity;
    this.enemies.forEach((e) => {
      const d = (e.x - p.x) ** 2 + (e.y - p.y) ** 2;
      if (d < bestD) {
        bestD = d;
        bestX = e.x;
        bestY = e.y;
      }
    });
    // 보스가 있으면 **보스를 우선 조준한다.**
    // 가장 가까운 적만 노리게 두면 잡몹이 항상 더 가까워 보스에 피해가 거의 안 들어가고,
    // 타이머가 멈춘 채 보스전이 끝나지 않는다(시뮬레이터에서 실제로 720초 교착 발생).
    if (this.boss.active) {
      bestD = 0;
      bestX = this.boss.x;
      bestY = this.boss.y;
    }
    if (bestD === Infinity) return null;
    return Math.atan2(bestY - p.y, bestX - p.x);
  }

  private fireWeapons(dt: number) {
    const aim = this.aim();
    const p = this.player;

    for (const [id, level] of this.weapons) {
      const def = WEAPON_BY_ID.get(id);
      if (!def) continue;
      const spec = def.spec(level);
      const cd = (this.cooldowns.get(id) ?? 0) - dt;
      if (cd > 0) {
        this.cooldowns.set(id, cd);
        continue;
      }
      this.cooldowns.set(id, spec.cooldown / this.stats.rate);
      this.shotsFired++;

      const ctx: FireContext = {
        px: p.x,
        py: p.y,
        stats: this.stats,
        aim,
        spawn: (init) => {
          const pr = this.projectiles.spawn();
          pr.pid = nextPid();
          pr.kind = init.kind;
          pr.x = init.x ?? p.x;
          pr.y = init.y ?? p.y;
          pr.px = pr.x;
          pr.py = pr.y;
          pr.vx = init.vx ?? 0;
          pr.vy = init.vy ?? 0;
          pr.radius = init.radius ?? 8;
          pr.damage = (init.damage ?? 1) * this.stats.power;
          pr.pierce = init.pierce ?? 0;
          pr.life = init.life ?? 1;
          pr.knockback = init.knockback ?? 0;
          pr.angle = init.angle ?? 0;
          pr.orbitRadius = init.orbitRadius ?? 0;
          pr.orbitSpeed = init.orbitSpeed ?? 0;
          pr.splash = init.splash ?? 0;
          pr.rehit = init.rehit ?? 0;
          pr.owner = id;
        },
      };
      def.fire(ctx, spec);
    }
  }

  /* ─────────────────────────── 투사체 ─────────────────────────── */

  private stepProjectiles(dt: number) {
    const p = this.player;
    this.projectiles.forEach((pr) => {
      stepProjectile(pr, dt, p.x, p.y);
      if (!pr.alive) return;

      const reach = pr.radius + maxEnemyRadius;
      this.grid.query(pr.x, pr.y, reach, (i) => {
        if (!pr.alive) return;
        const e = this.enemies.at(i);
        if (!e.alive) return;

        const kind = ENEMY_KINDS[e.kind];
        const rr = pr.radius + kind.radius;
        if ((pr.x - e.x) ** 2 + (pr.y - e.y) ** 2 > rr * rr) return;

        if (e.lastPid === pr.pid) {
          if (pr.rehit <= 0) return;
          if (this.time - e.lastHitAt < pr.rehit) return;
        }
        e.lastPid = pr.pid;
        e.lastHitAt = this.time;

        this.damage(e, pr.damage);
        if (pr.knockback > 0) {
          const d = Math.hypot(e.x - pr.x, e.y - pr.y) || 1;
          e.kx += ((e.x - pr.x) / d) * pr.knockback;
          e.ky += ((e.y - pr.y) / d) * pr.knockback;
        }
        if (pr.splash > 0) {
          this.splash(pr.x, pr.y, pr.splash, pr.damage * 0.6, pr.pid);
          pr.alive = false;
          this.shakeRequest += 0.12;
          return;
        }
        if (pr.pierce > 0) pr.pierce--;
        else pr.alive = false;
      });

      // 보스 피격
      if (pr.alive && this.boss.active) {
        const b = this.boss;
        const rr = pr.radius + b.def.radius;
        if ((pr.x - b.x) ** 2 + (pr.y - b.y) ** 2 <= rr * rr) {
          const fresh = b.lastPid !== pr.pid || (pr.rehit > 0 && this.time - b.lastHitAt >= pr.rehit);
          if (fresh) {
            b.lastPid = pr.pid;
            b.lastHitAt = this.time;
            this.damageBoss(pr.damage);
          }
          if (pr.splash > 0) {
            this.splash(pr.x, pr.y, pr.splash, pr.damage * 0.6, pr.pid);
            pr.alive = false;
          } else if (pr.pierce > 0) pr.pierce--;
          else pr.alive = false;
        }
      }
    });
  }

  private splash(x: number, y: number, radius: number, dmg: number, pid: number) {
    this.grid.query(x, y, radius + maxEnemyRadius, (i) => {
      const e = this.enemies.at(i);
      if (!e.alive || e.lastPid === pid) return;
      const kind = ENEMY_KINDS[e.kind];
      const rr = radius + kind.radius;
      if ((x - e.x) ** 2 + (y - e.y) ** 2 > rr * rr) return;
      e.lastPid = pid;
      e.lastHitAt = this.time;
      this.damage(e, dmg);
    });
  }

  private rollDamage(amount: number) {
    return this.rng() < this.stats.crit ? amount * this.stats.critMul : amount;
  }

  private damage(e: Enemy, amount: number) {
    e.hp -= this.rollDamage(amount);
    e.flash = 0.12;
    e.hurt = HURT_TIME;
    this.hitsLanded++;
    if (e.hp <= 0) this.kill(e);
  }

  private damageBoss(amount: number) {
    const b = this.boss;
    if (b.shielded) return; // 방어막 — 문제를 맞혀야 깨진다
    b.hp -= this.rollDamage(amount);
    b.flash = 0.1;
    this.hitsLanded++;
    // 반동은 번쩍임보다 길게 남긴다 — 큰 몸집이 움찔하는 게 보여야 맞는 느낌이 난다
    b.hurtT = 0.3;
    if (b.hp <= 0) this.killBoss();
    else this.checkShield();
  }

  private checkShield() {
    const b = this.boss;
    if (!b.pendingShields.length || b.shielded) return;
    const ratio = b.hp / b.maxHp;
    if (ratio <= b.pendingShields[0]) {
      b.pendingShields.shift();
      b.shielded = true;
      this.emit({ type: 'shield' });
    }
  }

  /** 테스트용 — 보스를 즉시 처치한다 */
  defeatBoss() {
    if (this.boss.active) {
      this.boss.hp = 0;
      this.boss.shielded = false;
      this.killBoss();
    }
  }

  /** 방어막 해제 — 문제를 맞혔을 때 바깥에서 호출 */
  breakShield() {
    this.boss.shielded = false;
    this.shakeRequest += 0.4;
  }

  private killBoss() {
    const b = this.boss;
    b.active = false;
    this.timeFrozen = false;
    this.arena.active = false;
    this.bossShots.clear();
    this.shockwave.active = false;
    this.kills++;
    this.addXp(b.def.xp);
    this.shakeRequest += 0.6;
    this.emit({ type: 'bossdown', id: b.def.id });

    if (b.def.id === 'final') {
      const acc = this.accuracyProvider?.() ?? 0;
      if ((acc ?? 0) >= HIDDEN_ACCURACY) {
        this.emit({ type: 'hidden' });
        this.spawnBoss('hidden');
        return;
      }
      this.over = 'cleared';
      this.emit({ type: 'gameover', reason: 'cleared' });
    } else if (b.def.id === 'hidden') {
      this.over = 'cleared';
      this.emit({ type: 'gameover', reason: 'cleared' });
    }
  }

  private kill(e: Enemy) {
    e.alive = false;
    this.kills++;
    const kind = ENEMY_KINDS[e.kind];
    const g = this.gems.spawn();
    g.x = e.x;
    g.y = e.y;
    g.vx = 0;
    g.vy = 0;
    g.xp = kind.xp;
    g.homing = false;
    g.speed = 0;

    if (kind.id === 'mimic' || kind.id === 'cat') {
      // 죽는 순간의 진행 방향을 넘겨, 쓰러지는 그림이 달리던 쪽을 향하게 한다
      const fx = e.x - e.px;
      this.emit({
        type: 'specialdown',
        kind: kind.id,
        x: e.x,
        y: e.y,
        facing: Math.abs(fx) > 0.001 ? (fx > 0 ? 1 : -1) : 1,
      });
    }
    if (kind.id === 'mimic') this.emit({ type: 'bonus' });
    else if (kind.id === 'cat') this.dropPickup('fish', e.x, e.y);
  }

  dropPickup(kind: PickupKind, x: number, y: number) {
    const p = this.pickups.spawn();
    p.kind = kind;
    p.x = x;
    p.y = y;
    p.age = 0;
  }

  /* ─────────────────────────── 적 · 보스 ─────────────────────────── */

  private stepEnemies(dt: number) {
    const p = this.player;
    const damp = Math.pow(B.enemy.knockbackDamp, dt);
    const enemyMod = this.biomeMod.enemy * this.roundMod.speed;

    this.enemies.forEach((e) => {
      e.px = e.x;
      e.py = e.y;
      if (e.flash > 0) e.flash -= dt;
      if (e.hurt > 0) e.hurt = Math.max(0, e.hurt - dt);

      const kind = ENEMY_KINDS[e.kind];
      let dx = p.x - e.x;
      let dy = p.y - e.y;
      const dist = Math.hypot(dx, dy) || 1;
      dx /= dist;
      dy /= dist;

      /**
       * 도망치는 적(고양이) — 스스로의 패턴으로 움직인다.
       *
       * 예전에는 플레이어 방향을 그대로 뒤집기만 했다. 그러면 고양이가 플레이어의
       * 움직임을 **거울처럼 따라 하는** 것으로 보여서, 쫓는 게 아니라 밀어내는
       * 느낌이 났다. 이제 두 가지 모드를 가진다.
       *
       *  · 맴돌기 — 일정 거리를 유지하며 옆으로 돈다. 가끔 방향을 바꾼다
       *  · 뿌리치기 — 다가오면 **정면 반대가 아니라 옆으로 꺾어** 짧게 튄다.
       *    튄 뒤에는 반드시 숨을 고른다. 안 그러면 영원히 못 잡는다
       */
      let speedMul = 1;
      if (kind.flee) {
        const C = B.special.cat;
        e.aiT += dt;
        if (e.dash > 0) e.dash -= dt;
        else if (e.rest > 0) e.rest -= dt;

        // 가까워졌는데 대시도 휴식도 아니면 튄다
        if (e.dash <= 0 && e.rest <= 0 && dist < C.fleeRadius) {
          e.dash = C.dashTime;
          e.rest = C.dashTime + C.dashRest;
          e.spin = -e.spin as 1 | -1; // 튈 때마다 꺾는 쪽을 바꾼다
        }

        if (e.dash > 0) {
          // 정면 반대에서 jukeAngle 만큼 꺾은 방향
          const away = Math.atan2(-dy, -dx) + C.jukeAngle * e.spin;
          dx = Math.cos(away);
          dy = Math.sin(away);
          speedMul = C.dashSpeed;
        } else {
          // 맴돌기 — 접선 방향 + 목표 반경으로의 약한 보정
          if (e.aiT > C.turnEvery) {
            e.aiT = 0;
            if (this.rng() < 0.5) e.spin = -e.spin as 1 | -1;
          }
          const tx = -dy * e.spin;
          const ty = dx * e.spin;
          // 너무 멀면 다가오고, 너무 가까우면 물러난다 (-1 ~ 1)
          const err = Math.max(-1, Math.min(1, (dist - C.orbitRadius) / C.orbitRadius));
          // 제자리를 도는 것처럼 보이지 않게 개체별 흔들림을 얹는다
          const wob = Math.sin(this.time * 1.7 + e.seed) * 0.28;
          dx = tx + (dx * err + tx * wob);
          dy = ty + (dy * err + ty * wob);
          const n = Math.hypot(dx, dy) || 1;
          dx /= n;
          dy /= n;
          speedMul = C.orbitSpeed;
        }
      }

      const sepR = kind.radius * 2;
      let sx = 0;
      let sy = 0;
      this.grid.query(e.x, e.y, sepR, (j) => {
        const o = this.enemies.at(j);
        if (o === e || !o.alive) return;
        const ox = e.x - o.x;
        const oy = e.y - o.y;
        const d2 = ox * ox + oy * oy;
        if (d2 > sepR * sepR || d2 === 0) return;
        const d = Math.sqrt(d2);
        const w = (sepR - d) / sepR;
        sx += (ox / d) * w;
        sy += (oy / d) * w;
      });

      e.x += (dx * kind.speed * speedMul * enemyMod + sx * B.enemy.separation + e.kx) * dt;
      e.y += (dy * kind.speed * speedMul * enemyMod + sy * B.enemy.separation + e.ky) * dt;
      // 이동한 거리만큼 애니메이션을 돌린다 — 미믹 뚜껑은 움직일 때만 여닫힌다
      e.anim += Math.hypot(e.x - e.px, e.y - e.py);
      e.kx *= damp;
      e.ky *= damp;

      if (p.invuln <= 0) {
        const hitR = kind.radius + B.player.radius;
        if ((p.x - e.x) ** 2 + (p.y - e.y) ** 2 < hitR * hitR) this.hurtPlayer(kind.damage, e.x, e.y);
      }

      if (
        Math.abs(p.x - e.x) > B.enemy.despawnDistance ||
        Math.abs(p.y - e.y) > B.enemy.despawnDistance
      ) {
        e.alive = false;
      }
    });
  }

  private stepBoss(dt: number) {
    const b = this.boss;
    if (!b.active) return;
    b.px = b.x;
    b.py = b.y;
    if (b.flash > 0) b.flash -= dt;
    if (b.hurtT > 0) b.hurtT = Math.max(0, b.hurtT - dt);

    const p = this.player;
    const dx = p.x - b.x;
    const dy = p.y - b.y;
    const d = Math.hypot(dx, dy) || 1;

    // 불 뿜는 동안에는 제자리에 선다 — 예고 동작이 있어야 피할 수 있다
    if (b.breathing <= 0) {
      b.x += (dx / d) * b.def.speed * dt;
      b.y += (dy / d) * b.def.speed * dt;
      if (Math.abs(dx) > 1) b.facing = dx > 0 ? 1 : -1;
    }
    b.anim += Math.hypot(b.x - b.px, b.y - b.py) + dt * 12; // 멈춰 있어도 날개는 친다

    // ── 불 뿜기
    if (b.breathing > 0) {
      b.breathing -= dt;
      // 화염 원뿔 안에 있으면 지속 피해
      const ang = Math.atan2(dy, dx);
      let diff = Math.abs(((ang - b.breathAngle + Math.PI) % (Math.PI * 2)) - Math.PI);
      if (d < b.def.breathRange && diff < 0.42) {
        p.hp = Math.max(0, p.hp - b.def.breathDps * dt);
        p.hurtT = Math.max(p.hurtT, 0.14); // 불길 속에서는 계속 움찔거린다
        if (p.hp <= 0) {
          this.over = 'dead';
          this.emit({ type: 'gameover', reason: 'dead' });
        }
      }
    } else {
      b.breathCd -= dt;
      if (b.breathCd <= 0) {
        b.breathCd = b.def.breathEvery;
        b.breathing = b.def.breathTime;
        b.breathAngle = Math.atan2(dy, dx); // 시작 시점 방향으로 고정 — 옆으로 피할 수 있다
      }
    }

    // 지속 피해(디버프) — 최종·히든전에서 시간이 플레이어 편이 아니게 만든다.
    // 무적 시간과 무관하게 들어간다. 피격이 아니라 저주이므로 회피 대상이 아니다
    const drain = b.def.drain;
    if (drain) {
      b.drainAcc += dt;
      while (b.drainAcc >= drain.everySeconds) {
        b.drainAcc -= drain.everySeconds;
        p.hp = Math.max(0, p.hp - drain.amount);
        if (p.hp <= 0) {
          this.over = 'dead';
          this.emit({ type: 'gameover', reason: 'dead' });
          return;
        }
      }
    }

    // 브레스 외 원거리 패턴
    this.stepBossAttacks(dt, Math.atan2(dy, dx));

    if (p.invuln <= 0 && d < b.def.radius + B.player.radius) this.hurtPlayer(b.def.damage, b.x, b.y);
  }

  /* ── 보스 원거리 공격 ── */

  private fireBossShot(kind: BossShotKind, angle: number) {
    const b = this.boss;
    const atk = BOSS_ATTACKS[b.def.id];
    const skin = b.def.skin;
    // 입 근처에서 나가야 드래곤이 뿜는 것으로 읽힌다
    const ox = b.x + Math.cos(angle) * b.def.radius * 0.9;
    const oy = b.y + Math.sin(angle) * b.def.radius * 0.9 - b.def.radius * 0.4;

    const shoot = (a: number, speedScale = 1) => {
      const sh = this.bossShots.spawn();
      sh.kind = kind;
      sh.x = ox;
      sh.y = oy;
      sh.px = sh.x;
      sh.py = sh.y;
      sh.vx = Math.cos(a) * atk.shotSpeed * speedScale;
      sh.vy = Math.sin(a) * atk.shotSpeed * speedScale;
      sh.radius = kind === 'nova' ? 12 : 16;
      sh.damage = atk.shotDamage;
      sh.life = 5;
      sh.hot = skin.fire[0];
      sh.cool = skin.fire[1];
    };

    if (kind === 'fireball') {
      shoot(angle);
    } else if (kind === 'spread') {
      const n = atk.spreadCount;
      const gap = 0.2;
      for (let i = 0; i < n; i++) shoot(angle + (i - (n - 1) / 2) * gap);
    } else {
      // 방사 — 보스를 중심으로 고르게. 사이를 빠져나가야 한다
      const n = atk.novaCount;
      for (let i = 0; i < n; i++) shoot(angle + (i / n) * Math.PI * 2, 0.85);
    }
  }

  private stepBossAttacks(dt: number, aimAngle: number) {
    const b = this.boss;
    const atk = BOSS_ATTACKS[b.def.id];

    // 브레스를 뿜는 동안에는 다른 공격을 겹치지 않는다 — 피할 틈을 준다
    if (b.breathing > 0) return;

    this.shotCd -= dt;
    if (this.shotCd <= 0) {
      this.shotCd = atk.every;
      const kind = atk.patterns[this.patternIdx % atk.patterns.length];
      this.patternIdx++;
      this.fireBossShot(kind, aimAngle);
    }

    if (!atk.shockwave) return;
    this.shockCd -= dt;
    if (this.shockCd <= 0 && !this.shockwave.active) {
      this.shockCd = atk.shockEvery;
      const w = this.shockwave;
      w.active = true;
      w.x = b.x;
      w.y = b.y;
      w.r = 0;
      w.maxR = atk.shockRadius;
      w.speed = atk.shockRadius / 0.55; // 약 0.55초에 걸쳐 퍼진다
      w.damage = atk.shockDamage;
      w.hitPlayer = false;
      w.telegraph = 0;
    }
  }

  private stepBossShots(dt: number) {
    const p = this.player;
    const hitR = B.player.radius;
    this.bossShots.forEach((sh) => {
      sh.px = sh.x;
      sh.py = sh.y;
      sh.x += sh.vx * dt;
      sh.y += sh.vy * dt;
      sh.life -= dt;
      if (sh.life <= 0) {
        sh.alive = false;
        return;
      }
      // 울타리 밖으로 나간 탄은 정리한다
      if (this.arena.active) {
        const d = Math.hypot(sh.x - this.arena.x, sh.y - this.arena.y);
        if (d > this.arena.radius + 60) {
          sh.alive = false;
          return;
        }
      }
      if (p.invuln > 0) return;
      const rr = sh.radius + hitR;
      if ((p.x - sh.x) ** 2 + (p.y - sh.y) ** 2 <= rr * rr) {
        sh.alive = false;
        this.hurtPlayer(sh.damage, sh.x, sh.y);
      }
    });
  }

  private stepShockwave(dt: number) {
    const w = this.shockwave;
    if (!w.active) return;
    // 먼저 바닥에 예고 원을 깔고, 그다음에 퍼진다.
    // 예고 없이 즉발이면 "왜 맞았는지" 알 수 없다
    if (w.telegraph < 1) {
      w.telegraph = Math.min(1, w.telegraph + dt / 0.45);
      return;
    }
    w.r += w.speed * dt;
    if (w.r >= w.maxR) {
      w.active = false;
      return;
    }
    if (w.hitPlayer || this.player.invuln > 0) return;
    const d = Math.hypot(this.player.x - w.x, this.player.y - w.y);
    // 파동의 띠에 닿을 때만 맞는다 — 중심에 서 있으면 이미 지나간 것
    if (Math.abs(d - w.r) < 34 + B.player.radius) {
      w.hitPlayer = true;
      this.hurtPlayer(w.damage, w.x, w.y);
    }
  }

  /**
   * 중간보스 교착 방지.
   * 타이머가 멈춘 상태에서 보스를 못 잡으면 판이 영원히 끝나지 않는다.
   * 일정 시간이 지나면 보스가 물러나고 타이머를 다시 흐르게 한다.
   * (최종보스는 예외 — 그건 엔딩이라 물러나면 안 된다)
   */
  private checkBossStall(dt: number) {
    if (!this.boss.active) {
      this.bossElapsed = 0;
      return;
    }
    this.bossElapsed += dt;
    if (this.boss.def.id === 'final') return;
    if (this.bossElapsed < B.boss.stallSeconds) return;

    this.boss.active = false;
    this.timeFrozen = false;
    this.arena.active = false;
    this.bossShots.clear();
    this.shockwave.active = false;
    this.bossElapsed = 0;
    this.emit({ type: 'bossflee', id: this.boss.def.id });
  }

  private hurtPlayer(amount: number, sx?: number, sy?: number) {
    const p = this.player;
    p.hp = Math.max(0, p.hp - amount * B.enemy.damageScaleAt(this.time));
    p.invuln = B.player.invulnAfterHit;
    // 맞은 쪽 반대로 밀려난다. 밀리는 방향은 비틀거리는 그림에도 그대로 쓴다
    if (sx !== undefined && sy !== undefined) {
      const dx = p.x - sx;
      const dy = p.y - sy;
      const d = Math.hypot(dx, dy) || 1;
      p.hurtDx = dx / d;
      p.hurtDy = dy / d;
      p.vx += p.hurtDx * B.player.hurtKnockback;
      p.vy += p.hurtDy * B.player.hurtKnockback;
    }
    p.hurtT = B.player.hurtMotion;
    this.shakeRequest += 0.25;
    if (p.hp <= 0) {
      this.over = 'dead';
      this.emit({ type: 'gameover', reason: 'dead' });
    }
  }

  /* ─────────────────────────── 보석 · 아이템 ─────────────────────────── */

  /**
   * 보석 흡수.
   *
   * 세 가지가 겹쳐 "따라오다 못 먹는" 보석이 자주 생겼다.
   *  1. **자석 범위를 벗어나면 추적이 끊겼다.** 플레이어가 계속 이동하면 보석이
   *     범위 밖으로 밀려나 관성만 남은 채 날아가 버렸다.
   *  2. **속도를 목표 방향으로 섞었다(가속·블렌딩).** 섞으면 **수직 성분이 남고**,
   *     플레이어가 움직여 목표 방향이 계속 회전하면 그 수직 성분이 해소되지 않아
   *     보석이 나선을 그리며 엉뚱한 곳으로 날아갔다. 이것이 회전의 원인이었다.
   *  3. **점으로만 판정했다.** 최고 속력이면 한 프레임에 15 단위를 건너뛰어
   *     픽업 반경(23)을 스쳐 지나가는 경우가 생겼다.
   *
   * 그래서 **곡선 추적을 버렸다.** 목표점을 조준해 두고, 플레이어가 그 점에서
   * 벗어나면 **다시 조준해 새 직선을 그린다.** 속도에 수직 성분이 아예 생기지
   * 않으므로 원리적으로 회전할 수 없다. 속력만 가속으로 붙인다.
   */
  private stepGems(dt: number) {
    const p = this.player;
    const magnet = B.player.magnetRadius * this.stats.magnet * this.biomeMod.gem;
    const pickR = B.player.radius + B.gem.radius;

    this.gems.forEach((g) => {
      const x0 = g.x;
      const y0 = g.y;

      if (!g.homing) {
        const dx = p.x - g.x;
        const dy = p.y - g.y;
        if (dx * dx + dy * dy < magnet * magnet) {
          g.homing = true;
          // 진입 순간의 속력을 이어받아 갑자기 멈춘 것처럼 보이지 않게 한다
          g.speed = Math.hypot(g.vx, g.vy);
        }
      }

      if (g.homing) {
        g.speed = Math.min(B.gem.maxSpeed, g.speed + B.gem.pullAccel * dt);
        // **매 프레임 플레이어를 다시 조준한다.** 조준점을 붙잡아 두면 플레이어가
        // 움직인 만큼 어긋나 수직 성분이 생기고, 그게 쌓이면 회전으로 보인다.
        const ax = p.x - g.x;
        const ay = p.y - g.y;
        const ad = Math.hypot(ax, ay) || 1;
        // 속도를 **섞지 않고 덮어쓴다.** 수직 성분이 항상 0 이라 회전할 수 없다
        g.vx = (ax / ad) * g.speed;
        g.vy = (ay / ad) * g.speed;
      }

      g.x += g.vx * dt;
      g.y += g.vy * dt;

      // 이동 궤적 전체로 판정한다 — 빠른 보석이 프레임 사이로 빠져나가지 못한다
      if (segDist2(x0, y0, g.x, g.y, p.x, p.y) <= pickR * pickR) {
        g.alive = false;
        this.addXp(g.xp);
        return;
      }

      // 따라오는 중인 보석은 정리하지 않는다. 먹으러 가던 것이 사라지면 억울하다
      if (
        !g.homing &&
        (Math.abs(p.x - g.x) > B.gem.despawnDistance || Math.abs(p.y - g.y) > B.gem.despawnDistance)
      ) {
        g.alive = false;
      }
    });
  }

  private stepPickups(dt: number) {
    const p = this.player;
    const r = B.special.pickupRadius + B.player.radius;
    this.pickups.forEach((it) => {
      it.age += dt;
      if ((p.x - it.x) ** 2 + (p.y - it.y) ** 2 < r * r) {
        it.alive = false;
        this.applyPickup(it.kind);
      }
    });
  }

  private applyPickup(kind: PickupKind) {
    if (kind === 'fish') {
      this.player.hp = Math.min(this.player.maxHp, this.player.hp + B.special.fishHeal);
    } else if (kind === 'magnet') {
      // 맵 전체 자석 — 흩어진 보석을 한꺼번에 회수한다.
      // 원작 측정에서 이 한 방에 레벨이 1~2 올랐다. 밸런싱 시 상한 검증 대상.
      let xp = 0;
      this.gems.forEach((g) => {
        xp += g.xp;
        g.alive = false;
      });
      this.gems.compact();
      if (xp) this.addXp(xp);
    } else {
      // 맵 전체 폭탄
      this.enemies.forEach((e) => this.damage(e, B.special.bombDamage));
      if (this.boss.active) this.damageBoss(B.special.bombDamage * 0.5);
      this.shakeRequest += 0.5;
    }
    this.emit({ type: 'pickup', kind });
  }

  /* ─────────────────────────── 성장 ─────────────────────────── */

  private addXp(amount: number) {
    const p = this.player;
    p.xp += amount;
    while (p.xp >= p.xpNext) {
      p.xp -= p.xpNext;
      p.level++;
      p.xpNext = B.level.xpToNext(p.level);
      this.levelUp();
    }
  }

  /**
   * 레벨업은 여기서 **적용하지 않는다.**
   * 바깥(main)이 게임을 멈추고 퀴즈를 띄운 뒤, 정답이면 카드 3택을 받아 적용한다.
   */
  private levelUp() {
    this.pendingLevelUps++;
    this.emit({ type: 'levelup', level: this.player.level });
  }

  /**
   * 대기 중인 레벨업을 하나 꺼낸다.
   *
   * `withQuiz` 가 false 면 문제 없이 곧바로 강화 카드를 준다. 문항 수를 줄이면서도
   * 성장 속도는 건드리지 않기 위한 장치다 — 레벨업 횟수 자체는 그대로다.
   * (XP 곡선으로 문항을 줄였다가 클리어율이 26%까지 떨어진 적이 있다)
   */
  takeLevelUp(): { withQuiz: boolean } | null {
    if (this.pendingLevelUps <= 0) return null;
    this.pendingLevelUps--;
    const before = this.levelUpsTotal;
    this.levelUpsTotal++;
    // 누적 기대 문항 수가 정수를 넘어설 때만 출제한다 — 비율을 결정론적으로 배분한다.
    // ceil 기준이라 첫 레벨업(1 × 0.8 → 1)은 반드시 포함된다
    const r = Math.max(0, Math.min(1, B.level.quizPerLevelUp));
    return { withQuiz: Math.ceil(this.levelUpsTotal * r) > Math.ceil(before * r) };
  }

  /** 테스트용 — 특정 시각으로 건너뛴다. 지나친 타임라인 큐는 발동하지 않는다. */
  skipTo(t: number) {
    this.time = t;
    this.director.skipTo(t);
  }

  rollChoices(n = 3): Upgrade[] {
    return rollUpgrades({ weapons: this.weapons, passives: this.passives }, this.rng, n);
  }

  /** 각성 판정 — 레벨업 문제를 맞힌 뒤에만 호출한다. */
  tryEvolve(): Evolution | null {
    const found = findEvolutions(this.weapons, this.passives);
    if (!found.length) return null;
    const e = found[0];
    this.weapons.delete(e.base);
    this.cooldowns.delete(e.base);
    this.weapons.set(e.result, 1);
    this.cooldowns.set(e.result, 0);
    this.emit({ type: 'awaken', evolution: e });
    return e;
  }

  /**
   * 초월 수련 결과 반영 — 맞힌 문제 수만큼 초월이 강해진다.
   * 문제를 푸는 것이 곧 힘이 되는 구조를 마지막 구간에서 한 번 더 보여 준다.
   */
  addTranscendBonus(correct: number) {
    this.trialBonus = correct;
  }

  /** 초월 — 9분 파워스파이크. 최종보스를 상대할 수 있게 해 준다. */
  private transcend() {
    this.transcended = true;
    // 초월 수련에서 맞힌 문제 1개당 +10%
    this.transcendBonus = {
      power: B.transcend.power + this.trialBonus * 0.1,
      rate: B.transcend.rate,
    };
    this.stats = this.recomputeStats();
    this.player.hp = this.player.maxHp;
    this.emit({ type: 'transcend' });
  }

  applyUpgrade(u: Upgrade) {
    if (u.type === 'weapon') {
      this.weapons.set(u.id, u.level);
      if (!this.cooldowns.has(u.id)) this.cooldowns.set(u.id, 0);
    } else {
      const before = this.stats.maxHp;
      this.passives.set(u.id, u.level);
      this.stats = this.recomputeStats();
      // 최대 체력이 늘면 그만큼 즉시 회복한다
      if (this.stats.maxHp / before > 1) {
        const newMax = B.player.maxHp * this.stats.maxHp;
        const delta = newMax - this.player.maxHp;
        this.player.maxHp = newMax;
        this.player.hp = Math.min(newMax, this.player.hp + delta);
      }
    }
    this.stats = this.recomputeStats();
  }

  reset(seed = 1, starter: WeaponId = STARTER_WEAPONS[0]) {
    this.enemies.clear();
    this.projectiles.clear();
    this.gems.clear();
    this.pickups.clear();
    this.weapons.clear();
    this.passives.clear();
    this.cooldowns.clear();
    this.weapons.set(starter, 1);
    this.cooldowns.set(starter, 0);
    this.transcendBonus = { power: 1, rate: 1 };
    this.trialBonus = 0;
    this.transcended = false;
    this.stats = this.recomputeStats();
    this.rng = makeRng(seed);
    this.director.reset();
    this.boss.active = false;
    this.timeFrozen = false;
    this.arena.active = false;
    this.bossShots.clear();
    this.shockwave.active = false;
    this.bossElapsed = 0;

    const p = this.player;
    p.x = p.y = p.px = p.py = 0;
    p.vx = p.vy = 0;
    p.maxHp = B.player.maxHp;
    p.hp = p.maxHp;
    p.invuln = 0;
    p.level = 1;
    p.xp = 0;
    p.xpNext = B.level.xpToNext(1);
    p.hurtT = 0;
    p.hurtDx = 0;
    p.hurtDy = 0;

    this.time = 0;
    this.kills = 0;
    this.over = null;
    this.spawnAcc = 0;
    this.shakeRequest = 0;
    this.pendingLevelUps = 0;
    this.shotsFired = 0;
    this.hitsLanded = 0;
    this.levelUpsTotal = 0;
  }
}
