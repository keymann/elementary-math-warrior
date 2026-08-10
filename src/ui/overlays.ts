/**
 * 퀴즈 · 강화 카드 오버레이.
 *
 * 두 가지 원칙을 지킨다 (원작 블랙박스 측정에서 확인한 좋은 결정들).
 *  1. **오답에 게임적 페널티를 주지 않는다.** 강화를 못 받을 뿐, 죽지 않는다.
 *     틀린 학생이 더 불리해지면 학습 도구로서 실패한다.
 *  2. **각성 짝꿍을 카드에 상시 표기한다.** 초등 대상에서 진화 조건을 숨기지 않는다.
 *
 * 접근성: 보기·카드는 최소 44px 터치 타깃, 좁은 화면에서 1열로 떨어진다.
 */
import type { GameQuiz } from '../quiz/types';
import type { Upgrade } from '../game/upgrades';
import type { Evolution } from '../game/evolution';
import { PASSIVE_BY_ID } from '../game/stats';

/**
 * 오버레이가 돌려주는 **한 문항의 응답.**
 *
 * `retry` 는 "틀렸고 정답도 봤는데, 새 문제로 한 번 더 하겠다"는 뜻이다.
 * 오버레이는 문제를 만들 수 없으므로 새 문항은 흐름(main)이 준비한다.
 */
export type QuizAnswer = 'correct' | 'wrong' | 'retry';

/**
 * 한 출제 슬롯의 **채점 결과.** (오버레이 응답과 구분한다)
 *
 * `retryCorrect` 를 따로 두는 이유 — **정답률과 점수를 다르게 반영해야** 한다.
 * 정답률(표시·칭호)은 첫 시도 기준이라 오답으로 세고, 점수는 절반만 인정한다.
 * 하나의 boolean 으로는 이 둘을 구분할 수 없다.
 */
export type QuizResult = 'correct' | 'retryCorrect' | 'wrong';

export class QuizOverlay {
  private root: HTMLElement;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'overlay quiz-overlay';
    parent.appendChild(this.root);
  }

  /**
   * 문제를 띄우고 응답을 돌려준다.
   *
   * 틀리면 **정답을 바로 보여 준다.** 답을 모른 채 넘어가면 배우는 게 없다.
   * 그다음 "다시 도전" 을 고르면 **같은 유형의 새 문제**를 받는다 —
   * 같은 문항을 다시 내면 방금 본 정답을 그대로 누르는 것이라 학습이 아니다.
   *
   * @param allowRetry 재도전 버튼을 띄울지. 재도전으로 나온 문항에는 false 를 준다(1회 제한)
   */
  ask(
    quiz: GameQuiz,
    tag = '레벨업 문제! 맞히면 강화를 골라요',
    allowRetry = true,
  ): Promise<QuizAnswer> {
    return new Promise((resolve) => {
      this.root.innerHTML = `
        <div class="panel quiz">
          <div class="tag">${tag}</div>
          <div class="q">${quiz.promptHtml}</div>
          <div class="choices">
            ${quiz.choices
              .map((c, i) => `<button class="choice" data-i="${i}"><span class="n">${i + 1}</span>${c}</button>`)
              .join('')}
          </div>
          <div class="explain"></div>
          <div class="retry-row"></div>
        </div>`;
      this.root.setAttribute('data-answer', String(quiz.answer)); // 자동화 테스트에서 정답을 고르기 위함
      this.root.classList.add('show');

      const explain = this.root.querySelector('.explain') as HTMLElement;
      const retryRow = this.root.querySelector('.retry-row') as HTMLElement;
      const buttons = [...this.root.querySelectorAll<HTMLButtonElement>('.choice')];

      const finish = (answer: QuizAnswer, delay: number) => {
        setTimeout(() => {
          this.hide();
          resolve(answer);
        }, delay);
      };

      const onPick = (picked: number) => {
        const ok = picked === quiz.answer;
        buttons.forEach((b, bi) => {
          b.disabled = true;
          if (bi === quiz.answer) b.classList.add('correct');
          else if (bi === picked) b.classList.add('wrong');
        });

        if (ok) {
          explain.innerHTML = '<b class="ok">정답! 강화를 골라요 🎉</b>';
          finish('correct', 550);
          return;
        }

        explain.innerHTML =
          `<b class="bad">아쉬워요.</b> 정답은 <b>${quiz.choicesText[quiz.answer]}</b> 였어요.`;

        if (!allowRetry) {
          explain.innerHTML += ' <span class="sub">이 유형은 곧 다시 나와요!</span>';
          finish('wrong', 1700);
          return;
        }

        // 정답을 확인한 뒤, 같은 유형의 **새 문제**로 한 번 더 도전할 수 있다
        explain.innerHTML += ' <span class="sub">비슷한 문제로 한 번 더 해볼까?</span>';
        retryRow.innerHTML = `
          <button class="retrybtn">🔄 새 문제로 다시 도전!</button>
          <button class="givebtn">넘어가기</button>`;
        (retryRow.querySelector('.retrybtn') as HTMLButtonElement).addEventListener('click', () =>
          finish('retry', 0),
        );
        (retryRow.querySelector('.givebtn') as HTMLButtonElement).addEventListener('click', () =>
          finish('wrong', 0),
        );
      };

      buttons.forEach((b) => b.addEventListener('click', () => onPick(Number(b.dataset.i))));
    });
  }

  hide() {
    this.root.classList.remove('show');
    this.root.innerHTML = '';
  }
}

export class CardOverlay {
  private root: HTMLElement;

  constructor(parent: HTMLElement) {
    this.root = document.createElement('div');
    this.root.className = 'overlay card-overlay';
    parent.appendChild(this.root);
  }

  pick(choices: Upgrade[]): Promise<Upgrade> {
    return new Promise((resolve) => {
      this.root.innerHTML = `
        <div class="panel cards">
          <h2>🎉 강화를 골라!</h2>
          <div class="card-row">
            ${choices
              .map((u, i) => {
                const partner =
                  u.type === 'weapon' && u.partner
                    ? `<span class="hint">✨ 각성 짝꿍 · ${PASSIVE_BY_ID.get(u.partner)?.emoji ?? ''} ${u.partner}</span>`
                    : '';
                const tag = u.isNew ? '<span class="new">NEW</span>' : `<span class="lv">Lv.${u.level}</span>`;
                return `<button class="card" data-i="${i}">
                  <span class="ico">${u.emoji}</span>
                  <span class="body">
                    <span class="nm">${u.id} ${tag}</span>
                    <span class="ds">${u.text}${partner}</span>
                  </span>
                </button>`;
              })
              .join('')}
          </div>
        </div>`;
      this.root.classList.add('show');
      this.root.querySelectorAll<HTMLButtonElement>('.card').forEach((b) =>
        b.addEventListener('click', () => {
          this.root.classList.remove('show');
          this.root.innerHTML = '';
          resolve(choices[Number(b.dataset.i)]);
        }),
      );
    });
  }
}

/** 각성 연출 — 짧게 보여주고 스스로 사라진다 */
export function showAwaken(parent: HTMLElement, e: Evolution, emoji: string): Promise<void> {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'awaken';
    el.innerHTML = `<div class="line">✨ 각성! ✨</div><div class="name">${emoji} ${e.result}</div>
      <div class="from">${e.base} + ${e.partner}</div>`;
    parent.appendChild(el);
    // CSS 애니메이션(2.4s)이 끝난 뒤에 치운다
    setTimeout(() => {
      el.remove();
      resolve();
    }, 2400);
  });
}
