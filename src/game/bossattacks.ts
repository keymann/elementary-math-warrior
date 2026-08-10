/**
 * 보스 공격 패턴 — 화염 브레스 외의 원거리 수단.
 *
 * 브레스 하나만 있으면 보스전이 "옆으로 비켜서서 때리기" 한 가지로 수렴한다.
 * 사거리·범위·타이밍이 다른 패턴을 섞어, **어디로 피할지를 매번 새로 판단**하게 만든다.
 *
 * 보스마다 쓰는 패턴이 다르다. 뒤로 갈수록 늘어나므로 같은 상대를 다시 만나도
 * 앞 단계에서 배운 대응이 그대로 통하지 않는다.
 *
 *  - 화염구(fireball)  : 단발 유도 없는 직선탄. 예고가 길어 초심자도 피할 수 있다
 *  - 탄막(spread)      : 부채꼴 다발. 정면을 비우고 옆으로 빠져야 한다
 *  - 방사(nova)        : 보스를 중심으로 원형 탄막. 사이를 빠져나가야 한다
 *  - 충격파(shockwave) : 보스 주변 광역 즉발. 붙어서 때리기만 하면 맞는다
 */
import { Pool } from '../core/pool';
import type { BossKindId } from './boss';

export type BossShotKind = 'fireball' | 'spread' | 'nova';

export type BossShot = {
  alive: boolean;
  kind: BossShotKind;
  x: number;
  y: number;
  px: number;
  py: number;
  vx: number;
  vy: number;
  radius: number;
  damage: number;
  /** 남은 수명(초) */
  life: number;
  /** 색 결정용 — 보스 스킨의 불꽃 색을 그대로 쓴다 */
  hot: string;
  cool: string;
};

export function makeBossShotPool() {
  return new Pool<BossShot>(
    () => ({
      alive: false,
      kind: 'fireball',
      x: 0,
      y: 0,
      px: 0,
      py: 0,
      vx: 0,
      vy: 0,
      radius: 14,
      damage: 10,
      life: 0,
      hot: '#ff8a3d',
      cool: '#ffd54a',
    }),
    64,
  );
}

/** 광역 충격파 — 투사체가 아니라 보스를 중심으로 퍼지는 원 */
export type Shockwave = {
  active: boolean;
  x: number;
  y: number;
  /** 현재 반경 */
  r: number;
  maxR: number;
  speed: number;
  damage: number;
  /** 이미 이 파동에 맞았는가 — 한 번만 맞는다 */
  hitPlayer: boolean;
  /** 0~1 예고 진행도. 1 이 되면 실제로 퍼지기 시작한다 */
  telegraph: number;
};

export type AttackSpec = {
  /** 이 보스가 쓰는 패턴 */
  patterns: BossShotKind[];
  /** 패턴 사용 주기(초) */
  every: number;
  /** 탄 속도 */
  shotSpeed: number;
  /** 탄 피해 */
  shotDamage: number;
  /** 탄막 갈래 수 */
  spreadCount: number;
  /** 방사 탄 개수 */
  novaCount: number;
  /** 광역 충격파 사용 여부 */
  shockwave: boolean;
  /** 충격파 주기(초) */
  shockEvery: number;
  shockDamage: number;
  shockRadius: number;
};

/**
 * 보스별 공격 구성.
 *
 * 새끼용은 단발만 쓴다 — 3분에 처음 만나는 보스라 패턴이 많으면 배울 틈이 없다.
 * 뒤로 갈수록 하나씩 늘려 마지막에는 네 가지를 모두 상대하게 된다.
 */
export const BOSS_ATTACKS: Record<BossKindId, AttackSpec> = {
  mid1: {
    patterns: ['fireball'],
    every: 3.4,
    shotSpeed: 260,
    shotDamage: 10,
    spreadCount: 3,
    novaCount: 8,
    shockwave: false,
    shockEvery: 99,
    shockDamage: 0,
    shockRadius: 0,
  },
  mid2: {
    patterns: ['fireball', 'spread'],
    every: 2.9,
    shotSpeed: 290,
    shotDamage: 13,
    spreadCount: 3,
    novaCount: 10,
    shockwave: true,
    shockEvery: 9,
    shockDamage: 16,
    shockRadius: 260,
  },
  final: {
    patterns: ['spread', 'nova', 'fireball'],
    every: 2.4,
    shotSpeed: 320,
    shotDamage: 16,
    spreadCount: 5,
    novaCount: 12,
    shockwave: true,
    shockEvery: 7.5,
    shockDamage: 20,
    shockRadius: 330,
  },
  hidden: {
    patterns: ['nova', 'spread', 'fireball'],
    every: 2,
    shotSpeed: 350,
    shotDamage: 19,
    spreadCount: 7,
    novaCount: 16,
    shockwave: true,
    shockEvery: 6,
    shockDamage: 24,
    shockRadius: 390,
  },
};
