import React, { useEffect, useRef } from 'react';
import { getPreloadedCatImages, NUM_UNIQUE_CATS } from '../services/assetPreloader';

const COPIES_PER_CAT = 2; // Each head duplicated twice = 24 cats in total
const TOTAL_CATS = NUM_UNIQUE_CATS * COPIES_PER_CAT;

/**
 * Bake each cat head + crisp die-cut shadow once onto an offscreen canvas sprite
 * so 60-120fps drawing uses pure hardware-accelerated blits without per-frame shadowBlur passes.
 */
function bakeCatSprite(img, radius, dpr, highlighted = false) {
  if (!img || !img.complete || img.naturalWidth === 0) return null;
  const pad = Math.ceil(12 * dpr);
  const size = Math.ceil(radius * 2);
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil(size * dpr) + pad * 2;
  canvas.height = Math.ceil(size * dpr) + pad * 2;

  const sctx = canvas.getContext('2d');
  sctx.save();
  sctx.scale(dpr, dpr);
  const origin = pad / dpr;
  sctx.shadowColor = highlighted ? 'rgba(232, 64, 44, 0.45)' : 'rgba(26, 26, 26, 0.28)';
  sctx.shadowBlur = highlighted ? 4 : 0;
  sctx.shadowOffsetX = highlighted ? 5 : 2.5;
  sctx.shadowOffsetY = highlighted ? 7 : 3.5;
  sctx.drawImage(img, origin, origin, size, size);
  sctx.restore();

  return {
    canvas,
    logicalSize: size + (pad * 2) / dpr,
    offset: size / 2 + pad / dpr,
  };
}

export default function FloatingCatCanvas({ paused = false }) {
  const canvasRef = useRef(null);
  const pausedRef = useRef(paused);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    const ctx = canvas.getContext('2d', { alpha: true });
    let animationFrameId;
    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    let width = window.innerWidth;
    let height = window.innerHeight;

    const syncCanvasBackingStore = () => {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
    };
    syncCanvasBackingStore();

    // Monitor-anchored virtual stage dimensions (centered at world origin 0,0)
    // Cats live permanently in world space so moving/resizing/maximizing NEVER reshuffles them.
    const scrW = typeof window.screen?.availWidth === 'number' && window.screen.availWidth > 0
      ? window.screen.availWidth
      : 1440;
    const scrH = typeof window.screen?.availHeight === 'number' && window.screen.availHeight > 0
      ? window.screen.availHeight
      : 900;
    const BASE_STAGE_W = Math.max(width, Math.min(1920, scrW));
    const BASE_STAGE_H = Math.max(height, Math.min(1080, scrH));
    const BASE_HALF_W = BASE_STAGE_W / 2;
    const BASE_HALF_H = BASE_STAGE_H / 2;

    // Obtain preloaded and decoded cat images
    const images = getPreloadedCatImages();

    // Pre-baked sprites per cat (normal + highlighted)
    const spriteCache = new Map();
    const getSprite = (cat, highlighted) => {
      if (!cat.img || !cat.img.complete || cat.img.naturalWidth === 0) return null;
      const key = `${cat.imgIdx}:${cat.radius}:${highlighted ? 1 : 0}:${dpr}`;
      if (!spriteCache.has(key)) {
        const baked = bakeCatSprite(cat.img, cat.radius, dpr, highlighted);
        if (baked) spriteCache.set(key, baked);
      }
      return spriteCache.get(key) || null;
    };

    // Cached exclusion boxes in WORLD coordinates (relative to viewport center)
    // Updated ONLY via ResizeObserver/resize events — zero getBoundingClientRect() inside rAF!
    let worldBlockedZones = [];
    let currentCenterHalfSpanX = 270;

    function measureBlockedZones() {
      const vwHalf = width / 2;
      const vhHalf = height / 2;
      const cardEl = document.querySelector('.landing-order-card');
      const heroEl = document.querySelector('.landing-hero');
      const zones = [];
      let maxHalfX = 240;

      const addBox = (el, padX, padY) => {
        if (!el) return;
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return;
        const left = r.left - vwHalf - padX;
        const right = r.right - vwHalf + padX;
        const top = r.top - vhHalf - padY;
        const bottom = r.bottom - vhHalf + padY;
        zones.push({
          left,
          right,
          top,
          bottom,
          cx: (left + right) / 2,
          cy: (top + bottom) / 2,
        });
        maxHalfX = Math.max(maxHalfX, Math.abs(left), Math.abs(right));
      };

      addBox(cardEl, 32, 22);
      addBox(heroEl, 32, 20);
      worldBlockedZones = zones;
      currentCenterHalfSpanX = Math.min(maxHalfX, Math.max(260, BASE_HALF_W - 190));
    }
    measureBlockedZones();

    // Particle sparks & click shockwaves (world coordinates)
    const sparks = [];
    const shockwaves = [];

    function addSparks(x, y, count = 4) {
      const colors = ['#E8402C', '#E5A93C', '#2A7B62', '#1A1A1A', '#FFFDF7'];
      for (let i = 0; i < count; i++) {
        const angle = Math.random() * Math.PI * 2;
        const speed = 2 + Math.random() * 4.5;
        sparks.push({
          x,
          y,
          vx: Math.cos(angle) * speed,
          vy: Math.sin(angle) * speed,
          size: 3 + Math.random() * 3.5,
          color: colors[Math.floor(Math.random() * colors.length)],
          alpha: 1,
          life: 22 + Math.random() * 15,
          maxLife: 37,
          isStar: Math.random() > 0.35,
        });
      }
    }

    // Initialize 24 cats in fixed world coordinates
    const cats = [];
    const sizes = [42, 46, 48, 52, 54, 58];
    for (let i = 0; i < TOTAL_CATS; i++) {
      const radius = (sizes[i % sizes.length] || 48) / 2;
      cats.push({
        id: i,
        imgIdx: 0,
        img: null,
        wing: 'left',
        x: 0,
        y: 0,
        baseHomeX: 0,
        baseHomeY: 0,
        homeX: 0,
        homeY: 0,
        radius,
        mass: radius * radius,
        vx: 0,
        vy: 0,
        angle: (Math.random() - 0.5) * 0.3,
        vAngle: 0,
        squish: 0,
        squishV: 0,
        currentScale: 0,
        popScale: 0,
        popScaleV: 0,
        popDelay: 0,
        isPopping: false,
        hasPopped: false,
        sparksSpawned: false,
        isHovered: false,
        isDragging: false,
        dragOffsetX: 0,
        dragOffsetY: 0,
        history: [],
        phase: (i * 1.618) % (Math.PI * 2),
        floatSpeed: 0.0008 + (i % 4) * 0.0002,
        idleRadiusX: 8 + (i % 3) * 3,
        idleRadiusY: 7 + (i % 3) * 2,
      });
    }

    // Deterministic rescale of existing world home anchors ONLY if viewport exceeds base stage
    // (e.g. moving window to a larger external display) — zero random reshuffling!
    function applyViewportScaleToHomes() {
      const marginX = Math.max(95, Math.min(130, Math.round(BASE_STAGE_W * 0.075)));
      const marginY = Math.max(85, Math.min(115, Math.round(BASE_STAGE_H * 0.11)));

      const activeHalfW = Math.max(BASE_HALF_W, width / 2);
      const activeHalfH = Math.max(BASE_HALF_H, height / 2);

      const baseWingAvailX = Math.max(120, (BASE_HALF_W - marginX) - currentCenterHalfSpanX);
      const activeWingAvailX = Math.max(120, (activeHalfW - marginX) - currentCenterHalfSpanX);
      const scaleX = activeWingAvailX / baseWingAvailX;
      const scaleY = (activeHalfH - marginY) / Math.max(120, BASE_HALF_H - marginY);

      for (const cat of cats) {
        const sign = cat.baseHomeX < 0 ? -1 : 1;
        const distFromCenterClear = Math.max(0, Math.abs(cat.baseHomeX) - currentCenterHalfSpanX);
        cat.homeX = sign * (currentCenterHalfSpanX + distFromCenterClear * scaleX);
        cat.homeY = cat.baseHomeY * scaleY;
      }
    }

    // Compute world-space scattered positions ONCE at load
    function initWorldPositions() {
      measureBlockedZones();

      const marginX = Math.max(95, Math.min(130, Math.round(BASE_STAGE_W * 0.075)));
      const marginY = Math.max(85, Math.min(115, Math.round(BASE_STAGE_H * 0.11)));

      const wingTop = -BASE_HALF_H + marginY;
      const wingBottom = BASE_HALF_H - marginY;

      const leftWingLeft = -BASE_HALF_W + marginX;
      const leftWingRight = Math.max(leftWingLeft + 140, -currentCenterHalfSpanX - 18);

      const rightWingRight = BASE_HALF_W - marginX;
      const rightWingLeft = Math.min(rightWingRight - 140, currentCenterHalfSpanX + 18);

      function generateWingPoints(minX, maxX, count, wingName) {
        const points = [];
        points.push({
          x: minX + Math.random() * (maxX - minX),
          y: wingTop + Math.random() * (wingBottom - wingTop),
          wing: wingName,
          radius: 24,
        });

        while (points.length < count) {
          let best = null;
          let maxScore = -1;
          for (let a = 0; a < 42; a++) {
            const cx = minX + Math.random() * (maxX - minX);
            const cy = wingTop + Math.random() * (wingBottom - wingTop);

            let minDist = Infinity;
            for (const p of points) {
              const d = Math.hypot(cx - p.x, cy - p.y);
              if (d < minDist) minDist = d;
            }
            const score = minDist * (0.75 + Math.random() * 0.5);
            if (score > maxScore) {
              maxScore = score;
              best = { x: cx, y: cy, wing: wingName, radius: 24 };
            }
          }
          points.push(best || {
            x: minX + Math.random() * (maxX - minX),
            y: wingTop + Math.random() * (wingBottom - wingTop),
            wing: wingName,
            radius: 24,
          });
        }
        return points;
      }

      const positions = [
        ...generateWingPoints(leftWingLeft, leftWingRight, 12, 'left'),
        ...generateWingPoints(rightWingLeft, rightWingRight, 12, 'right'),
      ];

      positions.forEach((p, idx) => {
        p.radius = cats[idx]?.radius || 24;
      });

      // Gentle collision relaxation keeping organic spread without overlaps
      for (let iter = 0; iter < 20; iter++) {
        for (let i = 0; i < positions.length; i++) {
          for (let j = i + 1; j < positions.length; j++) {
            const p1 = positions[i];
            const p2 = positions[j];
            if (p1.wing !== p2.wing) continue;

            const dx = p2.x - p1.x;
            const dy = p2.y - p1.y;
            const dist = Math.hypot(dx, dy);
            const minDist = p1.radius + p2.radius + 16;

            if (dist < minDist && dist > 0) {
              const overlap = (minDist - dist) * 0.5;
              const nx = dx / dist;
              const ny = dy / dist;
              p1.x -= nx * overlap;
              p1.y -= ny * overlap;
              p2.x += nx * overlap;
              p2.y += ny * overlap;
            }
          }
        }

        for (const p of positions) {
          if (p.wing === 'left') {
            p.x = Math.max(leftWingLeft, Math.min(leftWingRight, p.x));
          } else {
            p.x = Math.max(rightWingLeft, Math.min(rightWingRight, p.x));
          }
          p.y = Math.max(wingTop, Math.min(wingBottom, p.y));
        }
      }

      const rightPermutation = [7, 2, 9, 4, 11, 0, 6, 1, 8, 3, 10, 5];
      for (let imgIdx = 0; imgIdx < NUM_UNIQUE_CATS; imgIdx++) {
        const p1 = positions[imgIdx];
        const p2 = positions[12 + (rightPermutation[imgIdx] % 12)];

        const assignCat = (cat, pt, delayOffset) => {
          cat.imgIdx = imgIdx;
          cat.img = images[imgIdx];
          cat.wing = pt.wing;
          cat.baseHomeX = pt.x;
          cat.baseHomeY = pt.y;
          cat.homeX = pt.x;
          cat.homeY = pt.y;
          cat.x = pt.x;
          cat.y = pt.y;
          cat.vx = 0;
          cat.vy = 0;
          cat.popScale = 0;
          cat.popScaleV = 0;
          cat.popDelay = imgIdx * 32 + delayOffset + Math.random() * 12;
          cat.isPopping = false;
          cat.hasPopped = false;
          cat.sparksSpawned = false;
          cat.currentScale = 0;
        };

        assignCat(cats[2 * imgIdx], p1, 0);
        assignCat(cats[2 * imgIdx + 1], p2, 18);
      }

      applyViewportScaleToHomes();
      for (const cat of cats) {
        cat.x = cat.homeX;
        cat.y = cat.homeY;
      }
    }

    let popStarted = false;
    let entranceStartTime = 0;
    const startEntrancePop = () => {
      if (popStarted) return;
      popStarted = true;
      entranceStartTime = performance.now();
      initWorldPositions();
    };

    const allImagesReady = images.every((img) => img.complete && img.naturalWidth > 0);
    if (allImagesReady) {
      startEntrancePop();
    } else {
      images.forEach((img) => {
        if (!img.complete) {
          img.addEventListener('load', () => {
            if (images.every((i) => i.complete && i.naturalWidth > 0)) {
              startEntrancePop();
            }
          }, { once: true });
        }
      });
      setTimeout(startEntrancePop, 800);
    }

    // Mouse state in WORLD coordinates (relative to viewport center)
    const mouse = {
      x: -10000,
      y: -10000,
      prevX: -10000,
      prevY: -10000,
      vx: 0,
      vy: 0,
      isDown: false,
      draggedCat: null,
      active: false,
    };

    const toWorldCoords = (e) => {
      const rect = canvas.getBoundingClientRect();
      return {
        wx: e.clientX - rect.left - width / 2,
        wy: e.clientY - rect.top - height / 2,
      };
    };

    const handlePointerMove = (e) => {
      const { wx, wy } = toWorldCoords(e);

      if (mouse.prevX !== -10000) {
        mouse.vx = wx - mouse.prevX;
        mouse.vy = wy - mouse.prevY;
      }
      mouse.x = wx;
      mouse.y = wy;
      mouse.prevX = wx;
      mouse.prevY = wy;
      mouse.active = true;

      if (mouse.draggedCat) {
        const cat = mouse.draggedCat;
        const activeHalfW = Math.max(BASE_HALF_W, width / 2);
        const activeHalfH = Math.max(BASE_HALF_H, height / 2);
        const wallPadX = Math.max(55, Math.min(85, Math.round(activeHalfW * 0.1)));
        const wallPadY = Math.max(50, Math.min(80, Math.round(activeHalfH * 0.14)));

        const targetX = wx - cat.dragOffsetX;
        const targetY = wy - cat.dragOffsetY;
        cat.x = Math.max(-activeHalfW + wallPadX + cat.radius, Math.min(activeHalfW - wallPadX - cat.radius, targetX));
        cat.y = Math.max(-activeHalfH + wallPadY + cat.radius, Math.min(activeHalfH - wallPadY - cat.radius, targetY));
        cat.history.push({ x: cat.x, y: cat.y, t: performance.now() });
        if (cat.history.length > 5) cat.history.shift();
      }

      let anyHovered = false;
      for (const cat of cats) {
        if (cat.currentScale < 0.3) {
          cat.isHovered = false;
          continue;
        }
        const d = Math.hypot(cat.x - wx, cat.y - wy);
        const hitRadius = Math.max(38, cat.radius * 1.5);
        if (d <= hitRadius) {
          cat.isHovered = true;
          anyHovered = true;
        } else {
          cat.isHovered = false;
        }
      }

      canvas.style.cursor = mouse.draggedCat ? 'grabbing' : (anyHovered ? 'grab' : 'default');
    };

    const handlePointerDown = (e) => {
      const target = e.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'BUTTON' || target.closest('form') || target.closest('.landing-order-card'))) {
        return;
      }

      const { wx, wy } = toWorldCoords(e);
      mouse.isDown = true;

      let clickedCat = null;
      let minD = Infinity;
      for (const cat of cats) {
        if (cat.currentScale < 0.3) continue;
        const d = Math.hypot(cat.x - wx, cat.y - wy);
        const hitRadius = Math.max(40, cat.radius * 1.55);
        if (d <= hitRadius && d < minD) {
          minD = d;
          clickedCat = cat;
        }
      }

      if (clickedCat) {
        mouse.draggedCat = clickedCat;
        clickedCat.isDragging = true;
        clickedCat.dragOffsetX = wx - clickedCat.x;
        clickedCat.dragOffsetY = wy - clickedCat.y;
        clickedCat.squish = 0.35;
        clickedCat.history = [{ x: clickedCat.x, y: clickedCat.y, t: performance.now() }];
        canvas.style.cursor = 'grabbing';
        addSparks(clickedCat.x, clickedCat.y, 6);
      } else {
        shockwaves.push({
          x: wx,
          y: wy,
          r: 12,
          maxR: 220,
          strength: 22,
          alpha: 0.85,
        });
        addSparks(wx, wy, 6);
      }
    };

    const handlePointerUp = () => {
      if (mouse.draggedCat) {
        const cat = mouse.draggedCat;
        cat.isDragging = false;
        canvas.style.cursor = 'grab';

        if (cat.history.length >= 2) {
          const first = cat.history[0];
          const last = cat.history[cat.history.length - 1];
          const dt = Math.max(1, (last.t - first.t) / 16.6);
          cat.vx = ((last.x - first.x) / dt) * 0.95;
          cat.vy = ((last.y - first.y) / dt) * 0.95;
          const maxThrow = 20;
          cat.vx = Math.max(-maxThrow, Math.min(maxThrow, cat.vx));
          cat.vy = Math.max(-maxThrow, Math.min(maxThrow, cat.vy));
          cat.vAngle = cat.vx * 0.05 + (Math.random() - 0.5) * 0.15;
          cat.squish = 0.3;
        }
        cat.history = [];
        mouse.draggedCat = null;
      }
      mouse.isDown = false;
    };

    const handlePointerLeave = () => {
      mouse.active = false;
      mouse.x = -10000;
      mouse.y = -10000;
      mouse.prevX = -10000;
      mouse.prevY = -10000;
      if (mouse.draggedCat) {
        mouse.draggedCat.isDragging = false;
        mouse.draggedCat = null;
      }
      for (const cat of cats) cat.isHovered = false;
    };

    // Synchronous resize handler: never resets or reshuffles cats!
    // Updates viewport dimensions, updates cached exclusion rects, and immediately redraws
    // so dragging, snapping, or maximizing produces zero blank-frame flicker.
    const handleViewportChange = () => {
      syncCanvasBackingStore();
      measureBlockedZones();
      applyViewportScaleToHomes();
      if (!pausedRef.current) {
        draw();
      }
    };

    let ro = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(() => {
        measureBlockedZones();
      });
      const cardEl = document.querySelector('.landing-order-card');
      const heroEl = document.querySelector('.landing-hero');
      if (cardEl) ro.observe(cardEl);
      if (heroEl) ro.observe(heroEl);
    }

    window.addEventListener('resize', handleViewportChange);
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointerleave', handlePointerLeave);

    function updatePhysics(nowMs) {
      const activeHalfW = Math.max(BASE_HALF_W, width / 2);
      const activeHalfH = Math.max(BASE_HALF_H, height / 2);
      const wallPadX = Math.max(55, Math.min(85, Math.round(activeHalfW * 0.1)));
      const wallPadY = Math.max(50, Math.min(80, Math.round(activeHalfH * 0.14)));

      // 1. Cursor push
      if (mouse.active && !mouse.draggedCat) {
        const cursorRadius = 36;
        const mouseSpeed = Math.hypot(mouse.vx, mouse.vy);

        for (const cat of cats) {
          const dx = cat.x - mouse.x;
          const dy = cat.y - mouse.y;
          const dist = Math.hypot(dx, dy);
          const touchDist = cat.radius + cursorRadius;

          if (dist < touchDist && dist > 0) {
            const nx = dx / dist;
            const ny = dy / dist;
            const impulse = Math.max(6.0, Math.min(18, 6.0 + mouseSpeed * 0.85));

            cat.vx = nx * impulse + mouse.vx * 0.45;
            cat.vy = ny * impulse + mouse.vy * 0.45;
            cat.vAngle += (nx * mouse.vy - ny * mouse.vx) * 0.005 + (Math.random() - 0.5) * 0.12;
            cat.squish = 0.4;
            addSparks(cat.x, cat.y, 4);
          } else if (dist < 180 && dist > 0) {
            const forceRatio = Math.pow(1 - dist / 180, 1.4);
            const force = forceRatio * 2.6;
            cat.vx += (dx / dist) * force;
            cat.vy += (dy / dist) * force;
          }
        }

        mouse.vx *= 0.65;
        mouse.vy *= 0.65;
      }

      // 2. Shockwaves
      for (let i = shockwaves.length - 1; i >= 0; i--) {
        const sw = shockwaves[i];
        sw.r += 8;
        sw.alpha = Math.max(0, 0.85 * (1 - sw.r / sw.maxR));

        for (const cat of cats) {
          if (cat.isDragging) continue;
          const dx = cat.x - sw.x;
          const dy = cat.y - sw.y;
          const d = Math.hypot(dx, dy);

          if (Math.abs(d - sw.r) < 32 && d > 0) {
            const push = (sw.strength * (1 - sw.r / sw.maxR)) / Math.max(1, d * 0.025);
            cat.vx += (dx / d) * push;
            cat.vy += (dy / d) * push;
            cat.vAngle += (Math.random() - 0.5) * 0.12;
            cat.squish = 0.32;
            addSparks(cat.x, cat.y, 2);
          }
        }

        if (sw.r >= sw.maxR) shockwaves.splice(i, 1);
      }

      // 3. Cat-to-cat elastic collisions
      for (let i = 0; i < cats.length; i++) {
        for (let j = i + 1; j < cats.length; j++) {
          const c1 = cats[i];
          const c2 = cats[j];
          if (c1.currentScale < 0.4 || c2.currentScale < 0.4) continue;

          const dx = c2.x - c1.x;
          const dy = c2.y - c1.y;
          const dist = Math.hypot(dx, dy);
          const minDist = c1.radius + c2.radius;

          if (dist < minDist && dist > 0) {
            const overlap = minDist - dist;
            const nx = dx / dist;
            const ny = dy / dist;

            if (!c1.isDragging && !c2.isDragging) {
              c1.x -= nx * overlap * 0.5;
              c1.y -= ny * overlap * 0.5;
              c2.x += nx * overlap * 0.5;
              c2.y += ny * overlap * 0.5;
            } else if (c1.isDragging) {
              c2.x += nx * overlap;
              c2.y += ny * overlap;
            } else if (c2.isDragging) {
              c1.x -= nx * overlap;
              c1.y -= ny * overlap;
            }

            const kx = c1.vx - c2.vx;
            const ky = c1.vy - c2.vy;
            const p = (2 * (nx * kx + ny * ky)) / (c1.mass + c2.mass);
            const restitution = 0.92;

            if (!c1.isDragging) {
              c1.vx -= p * c2.mass * nx * restitution;
              c1.vy -= p * c2.mass * ny * restitution;
              c1.vAngle += (Math.random() - 0.5) * 0.08;
              c1.squish = Math.min(0.4, c1.squish + 0.24);
            }
            if (!c2.isDragging) {
              c2.vx += p * c1.mass * nx * restitution;
              c2.vy += p * c1.mass * ny * restitution;
              c2.vAngle += (Math.random() - 0.5) * 0.08;
              c2.squish = Math.min(0.4, c2.squish + 0.24);
            }

            addSparks((c1.x + c2.x) / 2, (c1.y + c2.y) / 2, 2);
          }
        }
      }

      // 4. World-space home spring + center UI repulsion + arena boundary bounce
      for (const cat of cats) {
        if (!cat.isDragging) {
          for (const zone of worldBlockedZones) {
            if (
              cat.x > zone.left &&
              cat.x < zone.right &&
              cat.y > zone.top &&
              cat.y < zone.bottom
            ) {
              const dx = cat.x - zone.cx;
              const dy = cat.y - zone.cy;
              const d = Math.hypot(dx, dy) || 1;
              cat.vx += (dx / d) * 1.1;
              cat.vy += (dy / d) * 0.65;
            }
          }

          const t = nowMs * cat.floatSpeed + cat.phase;
          const targetX = cat.homeX + Math.sin(t) * cat.idleRadiusX;
          const targetY = cat.homeY + Math.cos(t * 0.88) * cat.idleRadiusY;

          const dx = targetX - cat.x;
          const dy = targetY - cat.y;
          const distToHome = Math.hypot(dx, dy);

          const springK = distToHome > 40 ? 0.007 : 0.003;
          cat.vx += dx * springK;
          cat.vy += dy * springK;

          cat.vx *= 0.955;
          cat.vy *= 0.955;

          if (distToHome < 6) {
            cat.vx *= 0.97;
            cat.vy *= 0.97;
          }

          const speed = Math.hypot(cat.vx, cat.vy);
          if (speed > 16) {
            cat.vx = (cat.vx / speed) * 16;
            cat.vy = (cat.vy / speed) * 16;
          }

          cat.x += cat.vx;
          cat.y += cat.vy;

          const targetAngle = Math.sin(t * 0.5) * 0.05;
          cat.angle += (targetAngle - cat.angle) * 0.03;
          cat.vAngle *= 0.95;

          const minX = -activeHalfW + wallPadX;
          const maxX = activeHalfW - wallPadX;
          const minY = -activeHalfH + wallPadY;
          const maxY = activeHalfH - wallPadY;

          if (cat.x - cat.radius < minX) {
            cat.x = minX + cat.radius;
            cat.vx = Math.abs(cat.vx) * 0.82;
            cat.vAngle += (Math.random() - 0.5) * 0.07;
            cat.squish = 0.25;
            addSparks(cat.x - cat.radius, cat.y, 2);
          } else if (cat.x + cat.radius > maxX) {
            cat.x = maxX - cat.radius;
            cat.vx = -Math.abs(cat.vx) * 0.82;
            cat.vAngle += (Math.random() - 0.5) * 0.07;
            cat.squish = 0.25;
            addSparks(cat.x + cat.radius, cat.y, 2);
          }

          if (cat.y - cat.radius < minY && cat.vy < 0) {
            cat.y = minY + cat.radius;
            cat.vy = Math.abs(cat.vy) * 0.82;
            cat.vAngle += (Math.random() - 0.5) * 0.07;
            cat.squish = 0.25;
            addSparks(cat.x, cat.y - cat.radius, 2);
          } else if (cat.y + cat.radius > maxY) {
            cat.y = maxY - cat.radius;
            cat.vy = -Math.abs(cat.vy) * 0.82;
            cat.vAngle += (Math.random() - 0.5) * 0.07;
            cat.squish = 0.25;
            addSparks(cat.x, cat.y + cat.radius, 2);
          }
        }

        cat.squishV += (0 - cat.squish) * 0.2;
        cat.squishV *= 0.76;
        cat.squish += cat.squishV;

        if (!cat.hasPopped) {
          const elapsed = entranceStartTime ? nowMs - entranceStartTime : 9999;
          if (elapsed >= cat.popDelay) {
            cat.isPopping = true;
            cat.popScaleV += (1.0 - cat.popScale) * 0.16;
            cat.popScaleV *= 0.72;
            cat.popScale += cat.popScaleV;

            if (cat.popScale > 1.15 && !cat.sparksSpawned) {
              cat.sparksSpawned = true;
              addSparks(cat.x, cat.y, 3);
            }

            if (Math.abs(cat.popScale - 1.0) < 0.015 && Math.abs(cat.popScaleV) < 0.005) {
              cat.popScale = 1.0;
              cat.hasPopped = true;
              cat.isPopping = false;
              cat.currentScale = 1.0;
            } else {
              cat.currentScale = Math.max(0, cat.popScale);
            }
          } else {
            cat.currentScale = 0;
          }
        } else {
          const targetScale = cat.isDragging ? 1.35 : (cat.isHovered ? 1.25 : 1.0);
          cat.currentScale += (targetScale - cat.currentScale) * 0.2;
        }
      }

      // 5. Sparks
      for (let i = sparks.length - 1; i >= 0; i--) {
        const s = sparks[i];
        s.x += s.vx;
        s.y += s.vy;
        s.vx *= 0.94;
        s.vy *= 0.94;
        s.life--;
        s.alpha = s.life / s.maxLife;
        if (s.life <= 0) sparks.splice(i, 1);
      }
    }

    function draw() {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      // Translate camera origin to center of viewport -> world coordinates map cleanly 1:1
      const camX = width / 2;
      const camY = height / 2;
      const cullMargin = 90;

      // 1. Shockwaves
      for (const sw of shockwaves) {
        const sx = camX + sw.x;
        const sy = camY + sw.y;
        ctx.save();
        ctx.beginPath();
        ctx.arc(sx, sy, sw.r, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(232, 64, 44, ${sw.alpha * 0.6})`;
        ctx.lineWidth = 3.5;
        ctx.setLineDash([10, 6]);
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(sx, sy, Math.max(0, sw.r - 10), 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(229, 169, 60, ${sw.alpha * 0.5})`;
        ctx.lineWidth = 2.5;
        ctx.stroke();
        ctx.restore();
      }

      // 2. Sparks
      for (const s of sparks) {
        const sx = camX + s.x;
        const sy = camY + s.y;
        if (sx < -20 || sx > width + 20 || sy < -20 || sy > height + 20) continue;

        ctx.save();
        ctx.globalAlpha = Math.max(0, s.alpha);
        ctx.fillStyle = s.color;
        ctx.strokeStyle = '#1A1A1A';
        ctx.lineWidth = 1;

        if (s.isStar) {
          const sz = s.size * 1.5;
          ctx.beginPath();
          ctx.moveTo(sx, sy - sz);
          ctx.quadraticCurveTo(sx, sy, sx + sz, sy);
          ctx.quadraticCurveTo(sx, sy, sx, sy + sz);
          ctx.quadraticCurveTo(sx, sy, sx - sz, sy);
          ctx.quadraticCurveTo(sx, sy, sx, sy - sz);
          ctx.fill();
          ctx.stroke();
        } else {
          ctx.beginPath();
          ctx.arc(sx, sy, s.size, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }
        ctx.restore();
      }

      // 3. Cats (frustum-culled to visible viewport + pre-baked GPU sprite blit!)
      for (const cat of cats) {
        if (cat.currentScale <= 0.01) continue;
        const sx = camX + cat.x;
        const sy = camY + cat.y;
        if (sx < -cullMargin || sx > width + cullMargin || sy < -cullMargin || sy > height + cullMargin) {
          continue;
        }

        const sprite = getSprite(cat, cat.isHovered || cat.isDragging);
        if (!sprite) continue;

        ctx.save();
        ctx.translate(sx, sy);
        ctx.rotate(cat.angle);

        const s = cat.currentScale;
        ctx.scale(s * (1 + cat.squish), s * (1 - cat.squish));

        if (cat.isHovered || cat.isDragging) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(0, 0, cat.radius + 5, 0, Math.PI * 2);
          ctx.strokeStyle = cat.isDragging ? '#E8402C' : '#E5A93C';
          ctx.lineWidth = 3;
          ctx.setLineDash([6, 4]);
          ctx.stroke();
          ctx.restore();
        }

        ctx.drawImage(
          sprite.canvas,
          -sprite.offset,
          -sprite.offset,
          sprite.logicalSize,
          sprite.logicalSize
        );
        ctx.restore();
      }
    }

    function loop(nowMs) {
      if (!pausedRef.current) {
        updatePhysics(nowMs);
        draw();
      }
      animationFrameId = requestAnimationFrame(loop);
    }

    animationFrameId = requestAnimationFrame(loop);

    return () => {
      cancelAnimationFrame(animationFrameId);
      if (ro) ro.disconnect();
      window.removeEventListener('resize', handleViewportChange);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointerleave', handlePointerLeave);
      spriteCache.clear();
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: 'fixed',
        inset: 0,
        width: '100%',
        height: '100%',
        zIndex: 1,
        pointerEvents: 'auto',
      }}
    />
  );
}
