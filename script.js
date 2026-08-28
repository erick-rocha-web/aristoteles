/* ==========================================================================
   ARISTÓTELES ENSINANDO NO LICEU
   Scrollytelling com vídeo controlado 100% pelo scroll (frame-scrubbing).

   Arquitetura (resumo das decisões técnicas):
   - UM ÚNICO ScrollTrigger mestre, pinado, com scrub. Vários triggers pinados
     sobrepostos causam jank e recálculos de pin — por isso tudo pendura nele.
   - O onUpdate do mestre NÃO escreve em video.currentTime. Ele apenas guarda
     o progresso (0..1) numa variável. Escrever currentTime na cadência de
     eventos de scroll satura o decodificador de vídeo e trava o scrub.
   - UM ÚNICO loop de rAF (gsap.ticker) lê esse progresso e aplica:
       vídeo (lerp + quantização de frame) → crossfade → textos → UI.
     Nada dentro do loop lê layout (offsetTop/getBoundingClientRect).
   ========================================================================== */

(function () {
  'use strict';

  document.addEventListener('DOMContentLoaded', init);

  /* ----------------------------------------------------------------------
     CONSTANTES DE SCRUB
     ---------------------------------------------------------------------- */

  // O vídeo é 60 FPS: 1 frame = 1/60s. Arredondar o tempo alvo para o
  // múltiplo de frame mais próximo evita seeks "sub-frame" que o decodificador
  // resolveria para o mesmo quadro — trabalho puro desperdiçado.
  var FRAME_DURATION = 1 / 60;

  // Fator do lerp, normalizado para 60 fps (ver applySmoothing()).
  // Menor = deslizamento mais longo e macio, porém com mais atraso em
  // relação ao dedo/roda; maior = mais colado ao scroll, porém mais "seco".
  // 0.10 é o ponto em que o movimento deixa de parecer preso ao scroll
  // e passa a parecer uma câmera acompanhando a caminhada.
  var SMOOTHING = 0.10;

  // Diferença mínima (em segundos) para valer um novo seek.
  var SEEK_THRESHOLD = 0.001;

  // Faixa de progresso do crossfade final vídeo → foto.
  // Começa cedo (85%) e não em 97%: com apenas 3% do scroll a troca
  // acontecia praticamente num piscar, e a passagem para a seção do
  // clímax ficava seca. Agora a foto emerge ao longo de ~15% da rolagem.
  var CROSSFADE_START = 0.85;
  var CROSSFADE_END = 1.0;

  // Tempo máximo de espera pelo vídeo antes de liberar a experiência mesmo assim.
  var LOADER_TIMEOUT = 9000;

  // --- Transição Seção A → Seção B ------------------------------------
  // Quando o vídeo termina (progresso 1), ainda resta uma "cauda" de rolagem
  // de uma viewport inteira até a Seção B encostar no topo. Percorrer essa
  // cauda à mão é o trecho morto da experiência: nada mais se move, só uma
  // faixa escura subindo. SNAP_TRIGGER_RATIO é a fração da viewport que o
  // usuário precisa rolar depois do fim do vídeo para a página assumir o
  // comando e cobrir o resto do caminho de uma vez.
  var SNAP_TRIGGER_RATIO = 0.10;

  // Duração do salto assistido. Curto o bastante para ler como "corte",
  // longo o bastante para o olho acompanhar para onde a página foi.
  var SNAP_DURATION = 0.75;

  // Folga mínima (px) que ainda precisa faltar até a Seção B para valer o
  // salto. Abaixo disso o usuário já chegou lá por conta própria.
  var SNAP_MIN_DISTANCE = 24;

  /* ----------------------------------------------------------------------
     ESTADO COMPARTILHADO (escrito pelo ScrollTrigger, lido pelo ticker)
     ---------------------------------------------------------------------- */

  var state = {
    progress: 0,          // progresso bruto do ScrollTrigger mestre (0..1)
    smoothProgress: 0,    // o mesmo progresso, suavizado por lerp
    videoTime: 0,         // tempo do vídeo derivado do progresso suavizado
    lastSeekTime: -1,     // último valor efetivamente escrito em currentTime
    duration: 0,          // duração do vídeo em segundos
    videoReady: false,    // metadados carregados e seek possível
    videoFailed: false,   // erro definitivo de mídia → modo degradado permanente
    degraded: false,      // espera esgotada, mas o vídeo ainda pode chegar
    activeBlock: -1,      // índice do bloco de texto atualmente visível
    lastFade: -1,         // último valor aplicado no crossfade
    lastRailScale: -1,    // último valor aplicado na barra de progresso
    progressAxis: 'Y',    // eixo da barra de progresso (Y no desktop, X no mobile)
    hintHidden: false,
    snapping: false      // salto assistido A → B em andamento
  };

  var prefersReducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Referências de DOM resolvidas uma única vez (nada de query dentro do rAF).
  var dom = {};

  // Faixas de progresso dos blocos narrativos, lidas do HTML (data-start/data-end).
  var blocks = [];

  /* ======================================================================
     BOOTSTRAP
     ====================================================================== */
  function init() {
    if (!window.gsap || !window.ScrollTrigger) {
      console.warn('[Liceu] GSAP/ScrollTrigger não carregaram do CDN. A página segue legível, mas sem a experiência de scroll.');
      degradeGracefully('A experiência interativa não pôde ser carregada.');
      return;
    }

    gsap.registerPlugin(ScrollTrigger);
    // ScrollToPlugin é opcional: sem ele o salto A → B cai no scroll suave nativo.
    if (window.ScrollToPlugin) gsap.registerPlugin(ScrollToPlugin);

    // normalizeScroll SÓ em dispositivos de toque. Ele existe para domar o
    // scroll inercial do iOS/Android e o vaivém da barra de endereço; no
    // desktop, porém, ele intercepta os eventos de roda e substitui a rolagem
    // nativa por uma emulada, o que deixa o movimento perceptivelmente mais
    // duro e engasgado. Ali o scroll nativo do navegador é melhor.
    if (ScrollTrigger.isTouch === 1) {
      ScrollTrigger.normalizeScroll(true);
    }

    // Evita refresh() (e o solavanco de re-layout que vem junto) toda vez que
    // a barra de endereço do mobile aparece ou some mudando a altura da vh.
    ScrollTrigger.config({ ignoreMobileResize: true });

    cacheDom();
    collectBlocks();
    initIOSUnlock();
    initLoader();
    initResponsiveLayout();
    initResizeRefresh();
  }

  /**
   * cacheDom() — resolve todos os nós usados no loop de rAF antecipadamente.
   */
  function cacheDom() {
    dom.loader = document.getElementById('loader');
    dom.loaderBar = document.getElementById('loaderBarFill');
    dom.notice = document.getElementById('mediaNotice');
    dom.noticeText = document.getElementById('mediaNoticeText');
    dom.experience = document.getElementById('scrollExperience');
    dom.stage = document.getElementById('stage');
    dom.video = document.getElementById('scrollVideo');
    dom.photo = document.getElementById('stagePhoto');
    dom.progressFill = document.getElementById('progressFill');
    dom.dots = Array.prototype.slice.call(document.querySelectorAll('.progress__dot'));
    dom.hint = document.getElementById('scrollHint');
    dom.climax = document.getElementById('climaxReveal');
  }

  /**
   * collectBlocks() — lê as faixas de progresso declaradas no HTML.
   * Manter as faixas no markup evita duplicar a narrativa no JS.
   */
  function collectBlocks() {
    var nodes = document.querySelectorAll('.block');
    for (var i = 0; i < nodes.length; i++) {
      blocks.push({
        el: nodes[i],
        start: parseFloat(nodes[i].dataset.start),
        end: parseFloat(nodes[i].dataset.end)
      });
    }
  }

  /* ======================================================================
     LOADER — só liberamos o scrub quando o vídeo aceita seek
     ====================================================================== */
  function initLoader() {
    var video = dom.video;

    if (!video) {
      startExperience();
      return;
    }

    var released = false;

    function release() {
      if (released) return;
      released = true;
      clearTimeout(failSafe);
      hideLoader();
      startExperience();
    }

    // Fallback: se o vídeo demorar demais (rede lenta, aba em segundo plano),
    // liberamos a experiência assim mesmo para não prender o usuário.
    // IMPORTANTE: isto é um estado *temporário*, não uma desistência. Só o
    // evento 'error' declara o vídeo definitivamente indisponível — assim uma
    // rede lenta (ou uma aba oculta, onde o Chrome adia o download de mídia)
    // não condena a experiência ao modo degradado para sempre.
    var failSafe = setTimeout(function () {
      if (!state.videoReady) {
        console.warn('[Liceu] Tempo esgotado ao preparar assets/video.mp4. Seguindo em modo degradado até que o vídeo chegue.');
        enterDegradedMode('Carregando o vídeo — a narrativa continua.');
      }
      release();
    }, LOADER_TIMEOUT);

    // 'loadedmetadata' garante que video.duration é confiável.
    video.addEventListener('loadedmetadata', function () {
      state.duration = isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
      updateLoaderBar(0.35);
      if (state.duration > 0) {
        markVideoReady();
      } else {
        console.warn('[Liceu] Duração inválida em assets/video.mp4.');
      }
    }, { once: true });

    // O Chrome congela o download de mídia em abas ocultas. Quando a aba volta
    // a ficar visível, recomeçamos o carregamento que havia sido adiado.
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState !== 'visible') return;
      if (state.videoReady || state.videoFailed) return;
      if (video.networkState === video.NETWORK_NO_SOURCE) return;
      video.load();
    });

    // readyState >= 2 (HAVE_CURRENT_DATA) já permite seek com frame decodificado.
    video.addEventListener('loadeddata', function () {
      updateLoaderBar(0.7);
    }, { once: true });

    video.addEventListener('canplaythrough', function () {
      updateLoaderBar(1);
      release();
    }, { once: true });

    // Buffer suficiente costuma chegar antes de canplaythrough em arquivos longos.
    video.addEventListener('canplay', function () {
      updateLoaderBar(0.9);
      if (!state.videoReady && isFinite(video.duration) && video.duration > 0) {
        state.duration = video.duration;
        markVideoReady();
      }
      // Um pequeno respiro para o decodificador antes de começar a fazer seek.
      setTimeout(release, 250);
    }, { once: true });

    video.addEventListener('progress', function () {
      if (!state.duration || !video.buffered || !video.buffered.length) return;
      var buffered = video.buffered.end(video.buffered.length - 1) / state.duration;
      updateLoaderBar(Math.max(0.35, Math.min(buffered, 0.95)));
    });

    // Falha real de carregamento: avisa no console, mostra aviso discreto
    // e mantém o restante da experiência funcionando.
    video.addEventListener('error', function () {
      console.warn('[Liceu] Falha ao carregar assets/video.mp4. Verifique se o arquivo existe na pasta assets/.');
      state.videoFailed = true;
      state.videoReady = false;
      enterDegradedMode('Vídeo indisponível — a narrativa continua.');
      release();
    });

    if (dom.photo) {
      dom.photo.addEventListener('error', function () {
        console.warn('[Liceu] Falha ao carregar assets/foto.jpg. Verifique se o arquivo existe na pasta assets/.');
        showNotice('Imagem final indisponível.');
      });
    }

    // Se o navegador já tinha o arquivo em cache, os eventos podem ter passado.
    if (video.readyState >= 3) {
      state.duration = isFinite(video.duration) ? video.duration : 0;
      if (state.duration > 0) markVideoReady();
      updateLoaderBar(1);
      release();
    } else {
      video.load();
    }
  }

  /**
   * enterDegradedMode() — mostra a foto no lugar do vídeo sem interromper a
   * narrativa: os textos, o progresso e o clímax continuam funcionando.
   */
  function enterDegradedMode(message) {
    state.degraded = true;
    if (dom.video) dom.video.style.opacity = '0';
    if (dom.photo) dom.photo.style.opacity = '1';
    showNotice(message);
  }

  /**
   * markVideoReady() — libera o scrub e, se estávamos em modo degradado
   * (vídeo atrasado, não ausente), devolve o palco ao vídeo.
   */
  function markVideoReady() {
    if (state.videoFailed) return;
    state.videoReady = true;

    if (state.degraded) {
      state.degraded = false;
      // Zera o cache do crossfade para que o próximo frame do ticker
      // recalcule e reaplique as opacidades corretas.
      state.lastFade = -1;
      state.lastSeekTime = -1;
      state.videoTime = state.progress * state.duration;
      if (dom.notice) dom.notice.hidden = true;
      console.warn('[Liceu] assets/video.mp4 ficou pronto: retomando o scrub do vídeo.');
    }
  }

  function updateLoaderBar(ratio) {
    if (!dom.loaderBar) return;
    dom.loaderBar.style.transform = 'scaleX(' + ratio + ')';
  }

  function hideLoader() {
    if (!dom.loader) return;
    dom.loader.classList.add('is-hidden');
    // will-change some assim que a transição termina: manter a camada
    // promovida na GPU sem necessidade custa memória de vídeo.
    setTimeout(function () {
      dom.loader.style.willChange = 'auto';
      dom.loader.style.display = 'none';
    }, 900);
  }

  function showNotice(message) {
    if (!dom.notice || !dom.noticeText) return;
    dom.noticeText.textContent = message;
    dom.notice.hidden = false;
    setTimeout(function () { dom.notice.hidden = true; }, 6000);
  }

  /* ======================================================================
     INÍCIO DA EXPERIÊNCIA
     ====================================================================== */
  function startExperience() {
    initVideoScrub();
    initClimaxReveal();
    initSectionSnap();
    ScrollTrigger.refresh();
  }

  /* ======================================================================
     MECÂNICA CENTRAL — ScrollTrigger mestre + loop único de rAF
     ====================================================================== */
  function initVideoScrub() {
    // (c) Um único ScrollTrigger pinado para toda a Seção A.
    // pinSpacing: false porque a própria .scroll-experience (600vh) já fornece
    // o comprimento de scroll; deixar o GSAP inserir espaçador duplicaria a altura.
    ScrollTrigger.create({
      id: 'master',
      trigger: '.scroll-experience',
      start: 'top top',
      end: 'bottom bottom',
      pin: '.stage',
      pinSpacing: false,
      anticipatePin: 1,
      scrub: true,
      invalidateOnRefresh: true,
      // (d) O onUpdate SÓ registra o progresso. Nenhum seek, nenhuma
      // escrita de layout aqui — o trabalho pesado fica no ticker.
      onUpdate: function (self) {
        state.progress = self.progress;
      }
    });

    // (e) Loop único de rAF, alinhado ao ticker do GSAP.
    gsap.ticker.add(renderFrame);
  }

  /**
   * renderFrame() — o único loop de rAF da aplicação.
   *
   * A suavização foi hoisted para o nível do PROGRESSO, e não mais aplicada
   * só ao tempo do vídeo. Assim vídeo, textos, crossfade e barra de progresso
   * consomem todos o mesmo valor suavizado: nada dessincroniza, e a
   * experiência inteira desliza junto em vez de o vídeo deslizar enquanto o
   * resto salta de forma discreta a cada evento de scroll.
   */
  function renderFrame() {
    applySmoothing();
    scrubVideo();
    updateCrossfade(state.smoothProgress);
    updateTextReveals(state.smoothProgress);
    updateProgressUI(state.smoothProgress);
  }

  /**
   * applySmoothing() — lerp do progresso bruto rumo ao alvo do scroll.
   *
   * O fator é corrigido pelo deltaRatio: um lerp ingênuo de 0.10 "por frame"
   * anda ao dobro da velocidade num monitor de 120 Hz e pela metade quando a
   * aba engasga em 30 fps. A exponencial abaixo mantém a MESMA constante de
   * tempo em qualquer taxa de quadros, que é o que faz o movimento parecer
   * consistente em vez de aleatoriamente travado.
   */
  function applySmoothing() {
    if (prefersReducedMotion) {
      state.smoothProgress = state.progress;
      return;
    }

    var diff = state.progress - state.smoothProgress;

    // Perto o bastante: encaixa no alvo e evita a cauda infinita do lerp,
    // que geraria micro-seeks eternos sem diferença visível.
    if (Math.abs(diff) < 0.00002) {
      state.smoothProgress = state.progress;
      return;
    }

    var delta = gsap.ticker.deltaRatio(60); // 1 a 60 fps, 0.5 a 120 fps
    state.smoothProgress += diff * (1 - Math.pow(1 - SMOOTHING, delta));
  }

  /**
   * scrubVideo() — traduz progresso de scroll em video.currentTime.
   *
   * 1. targetTime = progresso × duração
   * 2. lerp: aproximamos o tempo atual do alvo em 15% por frame. Isso
   *    transforma saltos bruscos de scroll (roda do mouse, trackpad inercial)
   *    numa caminhada contínua, e ainda espalha os seeks no tempo.
   * 3. quantização em 1/60s: o vídeo é 60 FPS, então tempos entre frames
   *    são indistinguíveis visualmente e só geram trabalho de decodificação.
   * 4. limiar: seeks para praticamente o mesmo tempo são descartados.
   */
  function scrubVideo() {
    var video = dom.video;
    if (!video || !state.videoReady || state.videoFailed || !state.duration) return;

    // O lerp já foi aplicado em applySmoothing(); suavizar de novo aqui
    // empilharia dois atrasos e o vídeo ficaria arrastando atrás do texto.
    state.videoTime = state.smoothProgress * state.duration;

    var snapped = Math.round(state.videoTime / FRAME_DURATION) * FRAME_DURATION;

    // Nunca pedir o último instante exato: alguns decodificadores disparam
    // 'ended' ou devolvem quadro preto ao fazer seek para duration.
    var maxTime = state.duration - FRAME_DURATION;
    if (snapped > maxTime) snapped = maxTime;
    if (snapped < 0) snapped = 0;

    if (Math.abs(snapped - state.lastSeekTime) < SEEK_THRESHOLD) return;

    // Enfileirar um novo seek enquanto o anterior não terminou é a principal
    // causa de travamento do scrub. O lerp continua avançando, então o
    // próximo frame já pedirá o tempo correto e atualizado.
    if (video.seeking) return;

    state.lastSeekTime = snapped;
    try {
      video.currentTime = snapped;
    } catch (err) {
      console.warn('[Liceu] Seek recusado pelo navegador:', err);
    }
  }

  /**
   * updateCrossfade() — clímax vinculado ao scroll (não um disparo único).
   * Entre 97% e 100% o vídeo some enquanto a foto aparece, no mesmo
   * enquadramento e object-fit, criando a ilusão de que a cena vira quadro.
   */
  function updateCrossfade(progress) {
    // Em modo degradado a foto já ocupa o palco: nada a interpolar.
    if (state.videoFailed || state.degraded) return;

    var t = (progress - CROSSFADE_START) / (CROSSFADE_END - CROSSFADE_START);
    if (t < 0) t = 0;
    if (t > 1) t = 1;

    // smoothstep: a troca entra e sai de forma amortecida em vez de linear.
    // Sem isso percebe-se o instante exato em que a mistura começa e termina.
    t = t * t * (3 - 2 * t);

    // Escrita só quando há mudança perceptível (evita churn de estilo por frame).
    if (Math.abs(t - state.lastFade) < 0.002) return;
    state.lastFade = t;

    if (dom.video) dom.video.style.opacity = String(1 - t);
    if (dom.photo) dom.photo.style.opacity = String(t);
  }

  /**
   * updateTextReveals() — (f) sincroniza os 6 blocos usando o MESMO progresso
   * já calculado pelo ScrollTrigger mestre. Nenhum ScrollTrigger extra:
   * apenas a troca da classe .is-active, cuja transição vive no CSS.
   */
  function updateTextReveals(progress) {
    var next = -1;
    for (var i = 0; i < blocks.length; i++) {
      if (progress >= blocks[i].start && progress < blocks[i].end) {
        next = i;
        break;
      }
    }

    if (next === state.activeBlock) return; // nada mudou → nenhuma escrita no DOM

    if (state.activeBlock > -1) {
      blocks[state.activeBlock].el.classList.remove('is-active');
      if (dom.dots[state.activeBlock]) dom.dots[state.activeBlock].classList.remove('is-active');
    }
    if (next > -1) {
      blocks[next].el.classList.add('is-active');
      if (dom.dots[next]) dom.dots[next].classList.add('is-active');
    }
    state.activeBlock = next;
  }

  /**
   * updateProgressUI() — barra de progresso e dica inicial de scroll.
   * Usa transform (scaleY/scaleX), nunca height/width, para não causar reflow.
   */
  function updateProgressUI(progress) {
    if (dom.progressFill && Math.abs(progress - state.lastRailScale) > 0.002) {
      state.lastRailScale = progress;
      dom.progressFill.style.transform = 'scale' + state.progressAxis + '(' + progress + ')';
    }

    if (!state.hintHidden && progress > 0.02 && dom.hint) {
      state.hintHidden = true;
      dom.hint.classList.add('is-hidden');
    } else if (state.hintHidden && progress <= 0.02 && dom.hint) {
      state.hintHidden = false;
      dom.hint.classList.remove('is-hidden');
    }
  }

  /* ======================================================================
     CLÍMAX — timeline de revelação da obra
     ====================================================================== */
  function initClimaxReveal() {
    if (!dom.climax) return;

    var bg = document.getElementById('climaxBg');
    var vignette = document.getElementById('climaxVignette');
    var words = document.querySelectorAll('.climax__title .word');
    var divider = document.getElementById('climaxDivider');
    var subtitle = document.getElementById('climaxSubtitle');
    var listItems = document.querySelectorAll('.climax__list li');

    // Com movimento reduzido, entregamos o estado final sem coreografia.
    if (prefersReducedMotion) {
      gsap.set([bg], { opacity: 1, scale: 1 });
      gsap.set(vignette, { opacity: 1 });
      gsap.set([words, subtitle, listItems], { opacity: 1, y: 0 });
      gsap.set(divider, { scaleX: 1 });
      return;
    }

    // 1. FUNDO — vinculado ao scroll (scrub), e não a um disparo único.
    //
    // Por que separado da timeline: o pin da Seção A termina no exato instante
    // em que a .climax-reveal ainda está inteiramente abaixo da viewport. Se o
    // fundo só começasse a aparecer no gatilho de 'top 75%', o usuário veria
    // primeiro uma faixa preta subindo e só depois a foto surgir — era esse o
    // corte seco entre as seções. Ancorando o fade em 'top bottom', a foto já
    // está emergindo no primeiro pixel em que a seção encosta na tela, dando
    // continuidade ao crossfade que o palco acabou de fazer logo acima.
    gsap.fromTo(
      bg,
      { opacity: 0, scale: 1.08 },
      {
        opacity: 1,
        scale: 1,
        ease: 'none',
        scrollTrigger: {
          trigger: '.climax-reveal',
          start: 'top bottom',
          end: 'top 55%',
          scrub: true
        }
      }
    );

    var tl = gsap.timeline({
      defaults: { ease: 'power3.out' },
      scrollTrigger: {
        trigger: '.climax-reveal',
        start: 'top 75%',
        toggleActions: 'play none none reverse'
      },
      onComplete: function () {
        // will-change cumpriu seu papel: liberamos as camadas de GPU.
        // O fundo fica de fora: continua sendo animado pelo scrub acima.
        gsap.set([words, divider], { willChange: 'auto' });
      }
    });

    tl
      // 2. Vinheta escura garantindo contraste do texto
      .to(vignette, { opacity: 1, duration: 1.2 })
      // 3. Título, palavra a palavra
      .to(words, { opacity: 1, y: 0, duration: 0.9, stagger: 0.09 }, '-=0.95')
      // 6. Linha decorativa crescendo de 0 a 100% (via scaleX, sem reflow)
      .to(divider, { scaleX: 1, duration: 0.9, ease: 'power2.inOut' }, '-=0.5')
      // 4. Subtítulo, com pequeno atraso
      .to(subtitle, { opacity: 1, y: 0, duration: 0.8 }, '-=0.55')
      // 5. Itens da lista de importância, com stagger
      .to(listItems, { opacity: 1, y: 0, duration: 0.7, stagger: 0.14 }, '-=0.4');
  }

  /* ======================================================================
     TRANSIÇÃO A → B — salto assistido para o clímax
     ====================================================================== */

  /**
   * initSectionSnap() — assim que o usuário rola um pouco além do fim do
   * vídeo, a página leva sozinha até a Seção B, em vez de obrigá-lo a
   * atravessar a viewport restante no braço.
   *
   * O gatilho é um ScrollTrigger próprio (não pinado, sem scrub): ele apenas
   * observa a .climax-reveal cruzando a linha "fundo da viewport menos
   * SNAP_TRIGGER_RATIO" e dispara o tween. Como o pin da Seção A já terminou
   * nesse ponto, o salto não disputa layout com o palco.
   *
   * O controle continua sendo do usuário: qualquer empurrão contrário
   * (roda para cima, novo toque, tecla) mata o tween na hora.
   */
  function initSectionSnap() {
    if (!dom.climax) return;

    var snapTween = null;

    // Guarda de armamento: o navegador restaura a posição de scroll ao
    // recarregar a página, e um refresh() com a rolagem já dentro da faixa
    // dispararia onEnter — a experiência começaria dando um pulo sozinha.
    var armed = false;
    setTimeout(function () { armed = true; }, 600);

    function onUserOverride(e) {
      // A inércia do próprio gesto que disparou o salto vem para baixo e não
      // deve cancelá-lo; só cedemos o controle a quem empurra contra.
      if (e && e.type === 'wheel' && e.deltaY >= 0) return;
      if (snapTween) snapTween.kill();
      release();
    }

    function listen() {
      window.addEventListener('wheel', onUserOverride, { passive: true });
      window.addEventListener('touchstart', onUserOverride, { passive: true });
      window.addEventListener('keydown', onUserOverride);
    }

    function release() {
      snapTween = null;
      state.snapping = false;
      window.removeEventListener('wheel', onUserOverride);
      window.removeEventListener('touchstart', onUserOverride);
      window.removeEventListener('keydown', onUserOverride);
    }

    function snapToClimax() {
      if (!armed || state.snapping) return;

      var target = Math.round(dom.climax.getBoundingClientRect().top + window.pageYOffset);
      if (target - window.pageYOffset < SNAP_MIN_DISTANCE) return;

      state.snapping = true;

      // Com movimento reduzido, entregamos o destino sem a viagem.
      if (prefersReducedMotion) {
        window.scrollTo(0, target);
        release();
        return;
      }

      // Sem o ScrollToPlugin (CDN parcial), o scroll suave nativo faz o papel.
      if (!window.ScrollToPlugin) {
        if ('scrollBehavior' in document.documentElement.style) {
          window.scrollTo({ top: target, behavior: 'smooth' });
        } else {
          window.scrollTo(0, target);
        }
        setTimeout(release, SNAP_DURATION * 1000 + 200);
        return;
      }

      listen();
      snapTween = gsap.to(window, {
        duration: SNAP_DURATION,
        ease: 'power2.inOut',
        // autoKill: false — quem cancela é o onUserOverride, que sabe
        // distinguir intenção de inércia. O autoKill do plugin mataria o
        // tween com a própria inércia do gesto que o disparou.
        scrollTo: { y: target, autoKill: false },
        overwrite: 'auto',
        onComplete: release,
        onInterrupt: release
      });
    }

    ScrollTrigger.create({
      id: 'sectionSnap',
      trigger: '.climax-reveal',
      // Função em vez de string: a faixa é recalculada a cada refresh, então
      // acompanha mudanças de altura da viewport (barra de endereço no mobile).
      start: function () {
        return 'top bottom-=' + Math.round(window.innerHeight * SNAP_TRIGGER_RATIO);
      },
      end: 'top top',
      onEnter: snapToClimax
    });
  }

  /* ======================================================================
     RESPONSIVIDADE
     ====================================================================== */

  /**
   * initResponsiveLayout() — ajusta a altura do contêiner pinado por
   * breakpoint. No mobile, 600vh viraria um scroll interminável (a vh é
   * menor e o gesto de toque percorre menos pixels por movimento).
   * Também define o eixo da barra de progresso, que gira no mobile.
   */
  function initResponsiveLayout() {
    var mm = gsap.matchMedia();

    mm.add(
      {
        isMobile: '(max-width: 768px)',
        isTablet: '(min-width: 769px) and (max-width: 1024px)',
        isDesktop: '(min-width: 1025px)'
      },
      function (ctx) {
        var c = ctx.conditions;
        var heightVh = c.isMobile ? 420 : c.isTablet ? 520 : 600;

        state.progressAxis = c.isMobile ? 'X' : 'Y';
        state.lastRailScale = -1; // força a reescrita no eixo novo

        // gsap.set dentro do contexto é revertido automaticamente na troca
        // de breakpoint, sem sujar o CSS com estilos inline órfãos.
        gsap.set(dom.experience, { height: heightVh + 'vh' });

        ScrollTrigger.refresh();
      }
    );
  }

  /**
   * initResizeRefresh() — recalcula posições após o resize parar.
   * Debounce evita dezenas de refresh() durante o arrasto da janela.
   */
  function initResizeRefresh() {
    var timer = null;

    function onResize() {
      clearTimeout(timer);
      timer = setTimeout(function () {
        ScrollTrigger.refresh();
      }, 200);
    }

    window.addEventListener('resize', onResize, { passive: true });
    window.addEventListener('orientationchange', onResize, { passive: true });
  }

  /* ======================================================================
     iOS SAFARI — "unlock" do elemento de vídeo
     ====================================================================== */

  /**
   * initIOSUnlock() — o iOS bloqueia manipulação de mídia sem gesto do
   * usuário, o que faz o seek falhar silenciosamente. Um play() seguido de
   * pause() imediato dentro do primeiro gesto marca o elemento como
   * "destravado" para o resto da sessão. O vídeo nunca reproduz sozinho.
   */
  function initIOSUnlock() {
    var video = dom.video;
    if (!video) return;

    function unlock() {
      var attempt = video.play();
      if (attempt && typeof attempt.then === 'function') {
        attempt.then(function () {
          video.pause();
        }).catch(function () {
          // Bloqueio de autoplay é esperado aqui — o scrub segue funcionando.
        });
      } else {
        video.pause();
      }
      window.removeEventListener('touchstart', unlock);
      window.removeEventListener('click', unlock);
    }

    window.addEventListener('touchstart', unlock, { once: true, passive: true });
    window.addEventListener('click', unlock, { once: true });
  }

  /* ======================================================================
     MODO DEGRADADO (sem GSAP)
     ====================================================================== */

  /**
   * degradeGracefully() — se o CDN falhar, revelamos todo o conteúdo
   * estaticamente para que a narrativa continue legível.
   */
  function degradeGracefully(message) {
    var loader = document.getElementById('loader');
    if (loader) loader.style.display = 'none';

    var experience = document.getElementById('scrollExperience');
    if (experience) experience.style.height = 'auto';

    var stage = document.getElementById('stage');
    if (stage) stage.style.height = '100vh';

    var allBlocks = document.querySelectorAll('.block');
    for (var i = 0; i < allBlocks.length; i++) {
      allBlocks[i].style.position = 'relative';
      allBlocks[i].style.opacity = '1';
      allBlocks[i].style.transform = 'none';
      allBlocks[i].style.marginBottom = '1rem';
      allBlocks[i].style.top = 'auto';
      allBlocks[i].style.left = 'auto';
      allBlocks[i].style.right = 'auto';
    }

    var climaxParts = document.querySelectorAll('.climax__bg, .climax__vignette, .climax__subtitle, .climax__list li, .climax__title .word');
    for (var j = 0; j < climaxParts.length; j++) {
      climaxParts[j].style.opacity = '1';
      climaxParts[j].style.transform = 'none';
    }

    var divider = document.getElementById('climaxDivider');
    if (divider) divider.style.transform = 'scaleX(1)';

    var notice = document.getElementById('mediaNotice');
    var noticeText = document.getElementById('mediaNoticeText');
    if (notice && noticeText && message) {
      noticeText.textContent = message;
      notice.hidden = false;
    }
  }
})();
