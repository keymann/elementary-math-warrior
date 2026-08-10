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
 * 문제 결과.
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
   * 문제를 띄우고 결과를 돌려준다.
   *
   * **틀리면 한 번 더 도전할 기회를 준다.** 이때 두 가지를 지킨다.
   *  1. 첫 오답에서는 **정답을 공개하지 않는다.** 공개하면 재도전이 의미가 없다.
   *  2. 다시 도전은 **아래 버튼을 눌러야** 열린다. 보기를 계속 눌러 정답을 찾는
   *     것과 구분되어야 "한 번 더"라는 기회로 느껴진다.
   *
   * 이미 고른 오답은 잠긴 채로 남는다 — 소거는 학습의 일부다.
   */
  ask(quiz: GameQuiz, tag = '레벨업 문제! 맞히면 강화를 골라요'): Promise<QuizResult> {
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

      /** 0 = 첫 시도, 1 = 재도전 중 */
      let attempt = 0;
      const wrongPicked = new Set<number>();

      const reveal = (picked: number) => {
        buttons.forEach((b, bi) => {
          b.disabled = true;
          if (bi === quiz.answer) b.classList.add('correct');
          else if (bi === picked) b.classList.add('wrong');
        });
      };

      const finish = (result: QuizResult, delay: number) => {
        setTimeout(() => {
          this.hide();
          resolve(result);
        }, delay);
      };

      const openRetry = () => {
        retryRow.innerHTML = `
          <button class="retrybtn">🔄 한 번 더 도전!</button>
          <button class="givebtn">정답 보기</button>`;
        (retryRow.querySelector('.retrybtn') as HTMLButtonElement).addEventListener('click', () => {
          attempt = 1;
          retryRow.innerHTML = '';
          explain.innerHTML = '<b class="ok">다시 골라 보자! 남은 보기 중에 있어 🔎</b>';
          // 이미 고른 오답만 잠긴 채로 두고 나머지를 다시 연다
          buttons.forEach((b, bi) => {
            if (wrongPicked.has(bi)) return;
            b.disabled = false;
            b.classList.remove('wrong', 'correct');
          });
        });
        (retryRow.querySelector('.givebtn') as HTMLButtonElement).addEventListener('click', () => {
          retryRow.innerHTML = '';
          explain.innerHTML = `<b class="bad">정답은 <b>${quiz.choicesText[quiz.answer]}</b> 였어요.</b>`
            + ' <span class="sub">이 유형은 곧 다시 나와요!</span>';
          reveal(-1);
          finish('wrong', 1500);
        });
      };

      const onPick = (i: number) => {
        if (i === quiz.answer) {
          reveal(i);
          explain.innerHTML =
            attempt === 0
              ? '<b class="ok">정답! 강화를 골라요 🎉</b>'
              : '<b class="ok">두 번째에 맞혔어요! 잘했어요 👏</b> <span class="sub">점수는 조금만 올라가요</span>';
          finish(attempt === 0 ? 'correct' : 'retryCorrect', attempt === 0 ? 550 : 1100);
          return;
        }

        wrongPicked.add(i);
        if (attempt === 0) {
          // **정답을 공개하지 않는다.** 고른 것만 잠그고 재도전 버튼을 연다
          buttons.forEach((b, bi) => {
            b.disabled = true;
            if (bi === i) b.classList.add('wrong');
          });
          explain.innerHTML = '<b class="bad">아쉬워요.</b> <span class="sub">한 번 더 도전할 수 있어요!</span>';
          openRetry();
          return;
        }

        // 재도전에서도 틀렸다 — 이제 정답을 보여 준다
        reveal(i);
        explain.innerHTML = `<b class="bad">아쉬워요.</b> 정답은 <b>${quiz.choicesText[quiz.answer]}</b> 였어요.`
          + ' <span class="sub">이번엔 강화를 못 받지만 곧 다시 나와요!</span>';
        finish('wrong', 1700);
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
