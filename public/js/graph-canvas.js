import { ENTITY_TYPES } from './memory-graph.js';

/**
 * Interactive HiDPI Force-Directed Canvas Renderer for the Bi-Temporal Memory Graph.
 * Supports smooth physics relaxation, node dragging, zoom/pan, search hit highlighting,
 * and distinct styling for Active vs. Superseded (dashed amber) edges.
 */
export class MemoryGraphCanvas {
  constructor(canvas, { mini = false, onSelectEdge = null, onSelectNode = null } = {}) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.mini = mini;
    this.onSelectEdge = onSelectEdge;
    this.onSelectNode = onSelectNode;

    this.nodes = new Map();
    this.edges = [];
    this.highlightEdgeIds = new Set();
    this.selectedEdgeId = null;
    this.selectedNodeId = null;
    this.hoverNodeId = null;
    this.hoverEdgeId = null;

    this.panX = 0;
    this.panY = 0;
    this.zoom = mini ? 0.72 : 1;

    this.draggingNode = null;
    this.isPanning = false;
    this.lastPointer = { x: 0, y: 0 };
    this.rafId = null;
    this.alpha = 1;
    this.pulsePhase = 0;

    this.bindEvents();
    this.resize();
    if (typeof ResizeObserver !== 'undefined' && this.canvas?.parentElement) {
      this._ro = new ResizeObserver(() => this.resize());
      this._ro.observe(this.canvas.parentElement);
    }
    this.startLoop();
  }

  resize() {
    if (!this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const prevW = this.width;
    const prevH = this.height;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = rect.width;
    this.height = rect.height;
    this.canvas.width = Math.round(rect.width * dpr);
    this.canvas.height = Math.round(rect.height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // Re-center nodes whenever canvas transitions from hidden (0px) or resizes noticeably
    if (this.nodes.size > 0 && (!prevW || !prevH || Math.abs(prevW - this.width) > 20 || Math.abs(prevH - this.height) > 20)) {
      const cx = this.width / 2;
      const cy = this.height / 2;
      const count = Math.max(1, this.nodes.size);
      let i = 0;
      for (const node of this.nodes.values()) {
        if (node.type === 'self') {
          node.x = cx;
          node.y = cy;
        } else if (!prevW || !prevH || this.mini) {
          const angle = (Math.PI * 2 * i) / count;
          const radius = this.mini ? 40 + (i % 2) * 14 : Math.min(this.width, this.height) * 0.34 + (i % 3) * 28;
          node.x = cx + Math.cos(angle) * radius;
          node.y = cy + Math.sin(angle) * radius;
        } else {
          node.x += (this.width - prevW) / 2;
          node.y += (this.height - prevH) / 2;
        }
        node.vx = 0;
        node.vy = 0;
        i += 1;
      }
      this.panX = 0;
      this.panY = 0;
      this.alpha = 0.85;
    }
  }

  setSnapshot(snapshot, { highlightEdgeIds = [] } = {}) {
    this.highlightEdgeIds = new Set(highlightEdgeIds);
    const nextNodes = new Map();
    const cx = (this.width || 680) / 2;
    const cy = (this.height || 440) / 2;
    const count = Math.max(1, snapshot.entities.length);

    snapshot.entities.forEach((ent, i) => {
      const existing = this.nodes.get(ent.id);
      if (existing) {
        nextNodes.set(ent.id, { ...existing, ...ent });
      } else {
        const angle = (Math.PI * 2 * i) / count;
        const radius = ent.type === 'self' ? 0 : (this.mini ? 40 + (i % 2) * 14 : 205 + (i % 3) * 32);
        nextNodes.set(ent.id, {
          ...ent,
          x: cx + Math.cos(angle) * radius,
          y: cy + Math.sin(angle) * radius,
          vx: 0,
          vy: 0,
          pinned: ent.type === 'self',
        });
      }
    });

    this.nodes = nextNodes;
    this.edges = snapshot.edges || [];
    this.alpha = Math.max(this.alpha, 0.7);
  }

  focusEdge(edgeId) {
    this.selectedEdgeId = edgeId;
    this.highlightEdgeIds.add(edgeId);
    const edge = this.edges.find((e) => e.id === edgeId);
    if (edge) {
      const a = this.nodes.get(edge.source);
      const b = this.nodes.get(edge.target);
      if (a && b && this.width && this.height) {
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        this.panX = this.width / 2 - mx * this.zoom;
        this.panY = this.height / 2 - my * this.zoom;
      }
    }
  }

  screenToWorld(clientX, clientY) {
    const rect = this.canvas.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    return {
      x: (sx - this.panX) / this.zoom,
      y: (sy - this.panY) / this.zoom,
    };
  }

  hitTestNode(wx, wy) {
    for (const node of this.nodes.values()) {
      const r = node.type === 'self' ? 22 : 15;
      const dx = wx - node.x;
      const dy = wy - node.y;
      if (dx * dx + dy * dy <= (r + 6) * (r + 6)) {
        return node;
      }
    }
    return null;
  }

  hitTestEdge(wx, wy) {
    let best = null;
    let bestDist = 14;
    for (const edge of this.edges) {
      const a = this.nodes.get(edge.source);
      const b = this.nodes.get(edge.target);
      if (!a || !b) continue;
      const dist = pointToSegmentDist(wx, wy, a.x, a.y, b.x, b.y);
      if (dist < bestDist) {
        bestDist = dist;
        best = edge;
      }
    }
    return best;
  }

  bindEvents() {
    if (!this.canvas || this.mini) return;

    this.canvas.addEventListener('pointerdown', (ev) => {
      const pt = this.screenToWorld(ev.clientX, ev.clientY);
      const hitNode = this.hitTestNode(pt.x, pt.y);
      if (hitNode) {
        this.draggingNode = hitNode;
        this.selectedNodeId = hitNode.id;
        this.selectedEdgeId = null;
        this.onSelectNode?.(hitNode);
        this.canvas.setPointerCapture(ev.pointerId);
        return;
      }
      const hitEdge = this.hitTestEdge(pt.x, pt.y);
      if (hitEdge) {
        this.selectedEdgeId = hitEdge.id;
        this.selectedNodeId = null;
        this.onSelectEdge?.(hitEdge);
        return;
      }
      this.isPanning = true;
      this.lastPointer = { x: ev.clientX, y: ev.clientY };
      this.canvas.setPointerCapture(ev.pointerId);
    });

    this.canvas.addEventListener('pointermove', (ev) => {
      if (this.draggingNode) {
        const pt = this.screenToWorld(ev.clientX, ev.clientY);
        this.draggingNode.x = pt.x;
        this.draggingNode.y = pt.y;
        this.draggingNode.vx = 0;
        this.draggingNode.vy = 0;
        this.alpha = Math.max(this.alpha, 0.25);
        return;
      }
      if (this.isPanning) {
        this.panX += ev.clientX - this.lastPointer.x;
        this.panY += ev.clientY - this.lastPointer.y;
        this.lastPointer = { x: ev.clientX, y: ev.clientY };
        return;
      }
      const pt = this.screenToWorld(ev.clientX, ev.clientY);
      const n = this.hitTestNode(pt.x, pt.y);
      const e = n ? null : this.hitTestEdge(pt.x, pt.y);
      this.hoverNodeId = n?.id || null;
      this.hoverEdgeId = e?.id || null;
      this.canvas.style.cursor = n || e ? 'pointer' : 'grab';
    });

    const endDrag = () => {
      this.draggingNode = null;
      this.isPanning = false;
    };
    this.canvas.addEventListener('pointerup', endDrag);
    this.canvas.addEventListener('pointercancel', endDrag);

    this.canvas.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const factor = ev.deltaY < 0 ? 1.09 : 0.92;
        const rect = this.canvas.getBoundingClientRect();
        const mx = ev.clientX - rect.left;
        const my = ev.clientY - rect.top;
        const nextZoom = Math.max(0.45, Math.min(2.2, this.zoom * factor));
        this.panX = mx - ((mx - this.panX) / this.zoom) * nextZoom;
        this.panY = my - ((my - this.panY) / this.zoom) * nextZoom;
        this.zoom = nextZoom;
      },
      { passive: false }
    );
  }

  stepPhysics() {
    if (this.alpha < 0.015) return;
    const nodeList = [...this.nodes.values()];
    const cx = (this.width || 680) / 2;
    const cy = (this.height || 440) / 2;
    const repel = this.mini ? 750 : 8400;
    const springLen = this.mini ? 44 : 205;

    // Pairwise repulsion
    for (let i = 0; i < nodeList.length; i++) {
      for (let j = i + 1; j < nodeList.length; j++) {
        const a = nodeList[i];
        const b = nodeList[j];
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = 1;
          dy = 0.5;
          d2 = 1.25;
        }
        const force = (repel / d2) * this.alpha;
        const dist = Math.sqrt(d2);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        if (!a.pinned && a !== this.draggingNode) {
          a.vx -= fx;
          a.vy -= fy;
        }
        if (!b.pinned && b !== this.draggingNode) {
          b.vx += fx;
          b.vy += fy;
        }
      }
    }

    // Spring attraction along edges
    for (const edge of this.edges) {
      const a = this.nodes.get(edge.source);
      const b = this.nodes.get(edge.target);
      if (!a || !b) continue;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const dist = Math.sqrt(dx * dx + dy * dy) || 1;
      const targetLen = edge.viewStatus === 'superseded' ? springLen * 1.15 : springLen;
      const pull = (dist - targetLen) * 0.025 * this.alpha;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      if (!a.pinned && a !== this.draggingNode) {
        a.vx += fx;
        a.vy += fy;
      }
      if (!b.pinned && b !== this.draggingNode) {
        b.vx -= fx;
        b.vy -= fy;
      }
    }

    // Centering gravity + damping
    for (const node of nodeList) {
      if (node.pinned) {
        node.x += (cx - node.x) * 0.12;
        node.y += (cy - node.y) * 0.12;
        continue;
      }
      if (node === this.draggingNode) continue;
      node.vx += (cx - node.x) * 0.004 * this.alpha;
      node.vy += (cy - node.y) * 0.004 * this.alpha;
      node.vx *= 0.82;
      node.vy *= 0.82;
      node.x += node.vx;
      node.y += node.vy;
    }

    this.alpha *= 0.985;
  }

  draw() {
    if (!this.ctx || !this.width || !this.height) return;
    const ctx = this.ctx;
    const isDark = document.documentElement.dataset.theme === 'dark';

    ctx.clearRect(0, 0, this.width, this.height);

    // Subtle dot grid background (full view only)
    if (!this.mini) {
      const spacing = 28 * this.zoom;
      if (spacing >= 12) {
        ctx.fillStyle = isDark ? 'rgba(255,255,255,0.06)' : 'rgba(22,26,33,0.065)';
        const ox = ((this.panX % spacing) + spacing) % spacing;
        const oy = ((this.panY % spacing) + spacing) % spacing;
        for (let x = ox; x < this.width; x += spacing) {
          for (let y = oy; y < this.height; y += spacing) {
            ctx.fillRect(x, y, 1.2, 1.2);
          }
        }
      }
    }

    ctx.save();
    if (this.mini) {
      ctx.translate(0, 0);
    } else {
      ctx.translate(this.panX, this.panY);
      ctx.scale(this.zoom, this.zoom);
    }

    // Draw edges
    for (const edge of this.edges) {
      const a = this.nodes.get(edge.source);
      const b = this.nodes.get(edge.target);
      if (!a || !b) continue;

      const isSuperseded = edge.viewStatus === 'superseded';
      const isHit = this.highlightEdgeIds.has(edge.id);
      const isSelected = this.selectedEdgeId === edge.id || this.hoverEdgeId === edge.id;

      ctx.save();
      ctx.beginPath();
      if (isSuperseded) {
        ctx.setLineDash([5, 5]);
        ctx.strokeStyle = isSelected
          ? '#D97706'
          : isDark
            ? 'rgba(245, 158, 11, 0.5)'
            : 'rgba(194, 109, 31, 0.55)';
        ctx.lineWidth = isSelected ? 2.5 : 1.5;
      } else {
        ctx.setLineDash([]);
        ctx.strokeStyle = isHit
          ? '#2155CD'
          : isSelected
            ? '#2155CD'
            : isDark
              ? 'rgba(148, 163, 184, 0.42)'
              : 'rgba(33, 85, 205, 0.34)';
        ctx.lineWidth = isHit || isSelected ? 2.8 : 1.8;
      }

      ctx.moveTo(a.x, a.y);
      ctx.lineTo(b.x, b.y);
      ctx.stroke();

      // Directional arrow near target
      const ang = Math.atan2(b.y - a.y, b.x - a.x);
      const rB = b.type === 'self' ? 22 : this.mini ? 10 : 16;
      const ax = b.x - Math.cos(ang) * (rB + 3);
      const ay = b.y - Math.sin(ang) * (rB + 3);
      ctx.setLineDash([]);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(ax - Math.cos(ang - 0.4) * 7, ay - Math.sin(ang - 0.4) * 7);
      ctx.lineTo(ax - Math.cos(ang + 0.4) * 7, ay - Math.sin(ang + 0.4) * 7);
      ctx.closePath();
      ctx.fill();

      // Edge predicate label (full canvas only, offset slightly toward target to clear center hub)
      if (!this.mini) {
        const tPos = a.type === 'self' ? 0.57 : 0.5;
        const mx = a.x + (b.x - a.x) * tPos;
        const my = a.y + (b.y - a.y) * tPos;
        const labelText = isSuperseded ? `${edge.predicate}·退位` : edge.predicate;
        ctx.font = `500 10.5px "Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", sans-serif`;
        const tw = ctx.measureText(labelText).width;
        ctx.fillStyle = isDark ? 'rgba(18, 22, 30, 0.9)' : 'rgba(246, 245, 241, 0.94)';
        ctx.fillRect(mx - tw / 2 - 5, my - 8.5, tw + 10, 17);
        ctx.fillStyle = isSuperseded
          ? isDark
            ? '#FBBF24'
            : '#A65612'
          : isHit || isSelected
            ? '#2155CD'
            : isDark
              ? '#CBD5E1'
              : '#475569';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(labelText, mx, my);
      }

      ctx.restore();
    }

    // Draw nodes
    for (const node of this.nodes.values()) {
      const meta = ENTITY_TYPES[node.type] || ENTITY_TYPES.preference;
      const isSelf = node.type === 'self';
      const r = this.mini ? (isSelf ? 9 : 6) : (isSelf ? 20 : 13);
      const isSelected = this.selectedNodeId === node.id || this.hoverNodeId === node.id;
      const connectedHit = this.edges.some(
        (e) => this.highlightEdgeIds.has(e.id) && (e.source === node.id || e.target === node.id)
      );

      // Subtle pulse halo for hit or self node
      if (connectedHit || isSelected) {
        const pulse = 5 + Math.sin(this.pulsePhase) * 2.5;
        ctx.beginPath();
        ctx.arc(node.x, node.y, r + pulse, 0, Math.PI * 2);
        ctx.fillStyle = isDark ? 'rgba(96, 165, 250, 0.2)' : 'rgba(33, 85, 205, 0.14)';
        ctx.fill();
      }

      ctx.beginPath();
      ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
      ctx.fillStyle = isDark ? '#171C26' : '#FFFFFF';
      ctx.fill();
      ctx.lineWidth = isSelf ? 3 : 2.2;
      ctx.strokeStyle = meta.color;
      ctx.stroke();

      // Inner dot
      ctx.beginPath();
      ctx.arc(node.x, node.y, isSelf ? 6 : 4, 0, Math.PI * 2);
      ctx.fillStyle = meta.color;
      ctx.fill();

      if (!this.mini) {
        ctx.font = `${isSelf ? 600 : 500} ${isSelf ? 13 : 12}px "Segoe UI Variable", "PingFang SC", "Microsoft YaHei UI", sans-serif`;
        ctx.fillStyle = isDark ? '#E8EDF5' : '#161A21';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.fillText(node.label, node.x, node.y + r + 6);
      }
    }

    ctx.restore();
  }

  startLoop() {
    const tick = () => {
      this.pulsePhase += 0.05;
      this.stepPhysics();
      this.draw();
      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  destroy() {
    if (this.rafId) cancelAnimationFrame(this.rafId);
    this._ro?.disconnect();
  }
}

function pointToSegmentDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  let t = ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}
