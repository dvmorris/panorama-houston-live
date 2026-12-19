/**
 * 60fps Frustum-Culled Verified Circular Place Targets, Sanborn Block Numbers & Planar Street Overlay (V5.0).
 *
 * Coordinate-Space & Performance Preconditions:
 * 1. Zero-Allocation Linear Projection: Reads `{ scale, offsetX, offsetY, boundsPx, osdZoom }` once
 *    per frame from `osdController.getViewportTransform()` and maps master pixels `(px, py)` directly
 *    to CSS canvas coordinates via `sx = offsetX + px * scale`, `sy = offsetY + py * scale` without
 *    allocating `OSD.Point` wrappers.
 * 2. Discriminated Circle vs. Custom-Polygon Rendering: Pack-generated verified places render as
 *    clean exterior circles (`px`, `rPx`), while legacy or user-reshaped custom footprints render
 *    their explicit `poly` contour. Zero interior fill wash keeps Westyard's engraving sharp.
 * 3. Zoom-Progressive Disclosure: When `Verified Places` is ON, overview zoom (`osdZoom < 3.8`)
 *    shows subtle hairline Tier-1 landmark rings only; zooming `>= 3.8` reveals Tier-2 archival
 *    matches and Tier-3 Sanborn lot circles smoothly. Toggling `Verified Places` OFF hides all
 *    place rings for a 100% bare lithograph view.
 * 4. Street-First Planar Block Polygons & Surveyed Sanborn Badges: Renders verified street polylines
 *    with viewport-clipped arc-length midpoint labels (skipping unnamed cross-streets before anchor
 *    allocation), exact `polygonPx` (3..8-sided, 3..9+ vertex) block outlines (`Block Numbers` &
 *    live hover), shoelace-centered pills gated strictly to surveyed Borden/Sanborn block numbers,
 *    and a live circular Spyglass reticle across unlabeled blocks.
 */

import {
  formatStreetDisplayLabel,
  getBlockCenterPx,
  getBlockOutlinePx,
  hasSurveyedBlockNumber,
} from "../math/buildingIndex.js";
import { computeVisiblePolylineLabelAnchor } from "../math/paneViewportMath.js";
import { MIN_BLOCK_POLYGON_VERTICES, MIN_POLYGON_VERTICES } from "../math/schemaCatalogs.js";
import {
  CORRIDOR_PALETTE,
  HOVER_BLOCK_HALO_STROKE,
  HOVER_BLOCK_STROKE,
  HOVER_TIER_PALETTE,
  SELECTED_CONTOUR_STROKE,
  TIER_STROKE_PALETTE,
  getCorridorColor,
} from "../math/corridorPalette.js";

export const ZOOM_PROGRESSIVE_DETAIL_THRESHOLD = 3.8;
const OVERVIEW_ARTERIAL_MIN_WIDTH_PX = 26;
const SELECTED_SPOT_PALETTE = Object.freeze({
  haloStroke: "rgba(255, 251, 235, 0.94)",
  stroke: "#10b981",
  ringFill: "rgba(16, 185, 129, 0.16)",
  ringHalo: "rgba(255, 251, 235, 0.96)",
  dotFill: "#ecfdf5",
  dotStroke: "#047857",
});

function normalizeSelectedSpot(spot) {
  const hasPx =
    Array.isArray(spot?.px) && Number.isFinite(spot.px[0]) && Number.isFinite(spot.px[1]);
  if (!spot || (!spot.blockId && !hasPx)) return null;
  return {
    blockId: spot.blockId || null,
    px: hasPx ? [Math.round(spot.px[0]), Math.round(spot.px[1])] : null,
  };
}

function selectedSpotsEqual(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  if (a.blockId !== b.blockId) return false;
  if (Boolean(a.px) !== Boolean(b.px)) return false;
  return !a.px || (a.px[0] === b.px[0] && a.px[1] === b.px[1]);
}

function isCorridorVisibleOnPanorama(corridor, filterState) {
  if (!corridor || !filterState?.streetGrid) return false;
  if (corridor.waterwayClass === "excavated_modern_cutoff") {
    return Boolean(filterState.water && filterState.showModernCutoffsOn1891);
  }
  if (corridor.category.startsWith("waterway")) {
    return Boolean(filterState.water !== false);
  }
  if (corridor.category === "rail") {
    return Boolean(filterState.rail !== false);
  }
  // Street corridors on the panorama pane are rendered via the pixel-locked `<era>_street_lattice.json`
  // gutter centerlines rather than TPS-warped geographic polylines.
  return false;
}

function strokeProjectedPath(ctx, pts, scale, offsetX, offsetY, { close = false } = {}) {
  const minPts = close ? 3 : 2;
  if (!pts || pts.length < minPts) return;
  ctx.beginPath();
  ctx.moveTo(offsetX + pts[0][0] * scale, offsetY + pts[0][1] * scale);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(offsetX + pts[i][0] * scale, offsetY + pts[i][1] * scale);
  }
  if (close) ctx.closePath();
  ctx.stroke();
}

function strokeBuildingTarget(ctx, bld, scale, offsetX, offsetY, minScreenRadius = 5) {
  if (!bld) return;
  if (Array.isArray(bld.poly) && bld.poly.length >= MIN_POLYGON_VERTICES) {
    strokeProjectedPath(ctx, bld.poly, scale, offsetX, offsetY, { close: true });
    return;
  }
  if (!Array.isArray(bld.px) || bld.px.length < 2) return;
  const sx = offsetX + bld.px[0] * scale;
  const sy = offsetY + bld.px[1] * scale;
  const rScreen = Math.max(minScreenRadius, (Number(bld.rPx) || 16) * scale);
  ctx.beginPath();
  ctx.arc(sx, sy, rScreen, 0, Math.PI * 2);
  ctx.stroke();
}

function formatBlockCanvasBadge(blk) {
  if (!hasSurveyedBlockNumber(blk)) return "";
  if (Number.isInteger(blk.bordenBlock)) {
    return String(blk.bordenBlock);
  }
  if (typeof blk.sanbornBlockLabel === "string" && blk.sanbornBlockLabel.trim()) {
    return blk.sanbornBlockLabel
      .trim()
      .replace(/\bWard\b/gi, "Wd")
      .replace(/\bBlks?\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();
  }
  return typeof blk.sanbornBlock === "string" ? blk.sanbornBlock.trim() : "";
}

export function createRibbonCanvasController({
  canvasEl,
  paneEl,
  osdController,
  getBuildingIndex,
  getTransform,
  getCorridors,
  getFilterState,
  getCurateOverlayState = null,
  neatline = null,
  vignettes = null,
  geoBounds = null,
  corridorPxTraces = null,
}) {
  const ctx = canvasEl.getContext("2d");
  let hoveredBuildingId = null;
  let selectedBuildingId = null;
  let selectedSpot = null; // { blockId: string | null, px: [number, number] | null }
  let hoveredStreetId = null;
  let hoveredCorridorId = null;
  let hoveredBlockId = null;
  let hoverReticlePx = null;

  function render() {
    const w = paneEl.clientWidth || 900;
    const h = paneEl.clientHeight || 800;
    const dpr = globalThis.devicePixelRatio || 1;
    const targetW = Math.round(w * dpr);
    const targetH = Math.round(h * dpr);
    if (canvasEl.width !== targetW || canvasEl.height !== targetH) {
      canvasEl.width = targetW;
      canvasEl.height = targetH;
    }

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, w, h);

    const vp = osdController.getViewportTransform?.();
    if (!vp) {
      ctx.restore();
      return;
    }

    const { scale, offsetX, offsetY, boundsPx, osdZoom } = vp;
    const [minPx, minPy, maxPx, maxPy] = boundsPx;
    const filterState = getFilterState ? getFilterState() : {};
    const bIndex = getBuildingIndex ? getBuildingIndex() : null;

    // 1. Optional `Street Grid` Lens: Perspective-locked street polylines + era-truthful bayous
    if (filterState.streetGrid && bIndex) {
      const streets = bIndex.getStreets();
      const placedStreetLabels = [];

      for (let i = 0; i < streets.length; i++) {
        const st = streets[i];
        const [sbx0, sby0, sbx1, sby1] = st.bbox;
        if (sbx1 < minPx || sbx0 > maxPx || sby1 < minPy || sby0 > maxPy) continue;
        if (
          (st.status === "surviving" && filterState.surviving === false) ||
          ((st.status === "renamed" || st.status === "vanished") && filterState.changed === false)
        ) {
          continue;
        }

        const isHov = st.id === hoveredStreetId;
        const pts = st.pxPolyline;
        ctx.save();
        ctx.lineCap = "round";
        ctx.lineJoin = "round";

        if (isHov) {
          ctx.strokeStyle = "rgba(255, 255, 255, 0.92)";
          ctx.lineWidth = 7.5;
          strokeProjectedPath(ctx, pts, scale, offsetX, offsetY);
        }

        ctx.strokeStyle = isHov
          ? CORRIDOR_PALETTE.hovered
          : st.status === "vanished"
            ? CORRIDOR_PALETTE.vanished
            : st.status === "renamed"
              ? CORRIDOR_PALETTE.renamed
              : CORRIDOR_PALETTE.survivingGutter;
        ctx.lineWidth = isHov ? 3.8 : Math.max(1.4, Math.min(2.8, st.widthPx * scale * 0.22));
        ctx.globalAlpha = isHov ? 1.0 : 0.78;
        if (!isHov && (st.status === "vanished" || st.status === "renamed")) {
          ctx.setLineDash([7, 5]);
        }

        strokeProjectedPath(ctx, pts, scale, offsetX, offsetY);
        ctx.restore();

        // Render clean angled gutter street label along the visible viewport segment of the polyline.
        // Skip unnamed cross-streets BEFORE computing anchors or claiming screen-space boxes.
        const labelTxt = formatStreetDisplayLabel(st, {
          mode: "arrow",
          showModern: osdZoom >= 4.2,
        });
        const isOverviewPriority = st.widthPx >= OVERVIEW_ARTERIAL_MIN_WIDTH_PX;
        if (labelTxt && (osdZoom >= 2.2 || isHov || isOverviewPriority)) {
          const anchor = computeVisiblePolylineLabelAnchor(pts, {
            scale,
            offsetX,
            offsetY,
            width: w,
            height: h,
          });
          if (anchor) {
            ctx.save();
            ctx.font = "700 11px 'Plus Jakarta Sans', sans-serif";
            const tw = ctx.measureText(labelTxt).width;
            const halfW = tw / 2 + 7;
            const halfH = 10.5;
            const ca = Math.abs(Math.cos(anchor.angle));
            const sa = Math.abs(Math.sin(anchor.angle));
            const bx = halfW * ca + halfH * sa;
            const by = halfW * sa + halfH * ca;
            const box = [anchor.x - bx, anchor.y - by, anchor.x + bx, anchor.y + by];
            const collides =
              !isHov &&
              placedStreetLabels.some(
                (p) => box[0] < p[2] && box[2] > p[0] && box[1] < p[3] && box[3] > p[1]
              );
            if (!collides) {
              placedStreetLabels.push(box);
              ctx.translate(anchor.x, anchor.y);
              ctx.rotate(anchor.angle);
              ctx.fillStyle = isHov ? CORRIDOR_PALETTE.hovered : "rgba(24, 30, 38, 0.84)";
              ctx.beginPath();
              ctx.roundRect(-tw / 2 - 5, -8.5, tw + 10, 17, 4);
              ctx.fill();
              ctx.fillStyle = "#ffffff";
              ctx.textAlign = "center";
              ctx.textBaseline = "middle";
              ctx.fillText(labelTxt, 0, 0.5);
            }
            ctx.restore();
          }
        }
      }

      // Natural panorama-era bayous & steam rail lines (`isCorridorVisibleOnPanorama`),
      // strictly clipped inside `neatline` (and outside vignette cutouts) so distant TPS
      // projections never bleed across margins, titles, or border engravings.
      const xform = getTransform ? getTransform() : null;
      if (xform && typeof getCorridors === "function") {
        const corridors = (getCorridors() || []).filter((c) =>
          isCorridorVisibleOnPanorama(c, filterState)
        );
        const isFiniteNum = (v) => typeof v === "number" && Number.isFinite(v);
        const hasNeatline =
          Array.isArray(neatline) &&
          neatline.length === 4 &&
          neatline.every(isFiniteNum) &&
          neatline[2] > neatline[0] &&
          neatline[3] > neatline[1];
        const hasGeoBounds =
          Array.isArray(geoBounds) &&
          geoBounds.length === 4 &&
          geoBounds.every(isFiniteNum);
        const gbPadLng = 0.012;
        const gbPadLat = 0.01;
        const maxJumpPx = hasNeatline
          ? Math.max(1200, Math.hypot(neatline[2] - neatline[0], neatline[3] - neatline[1]) * 0.4)
          : 4000;
        ctx.save();
        if (hasNeatline && typeof ctx.clip === "function" && typeof ctx.rect === "function") {
          const [nx0, ny0, nx1, ny1] = neatline;
          ctx.beginPath();
          ctx.rect(
            offsetX + nx0 * scale,
            offsetY + ny0 * scale,
            (nx1 - nx0) * scale,
            (ny1 - ny0) * scale
          );
          let hasCutout = false;
          if (Array.isArray(vignettes)) {
            for (const vig of vignettes) {
              const cr = vig?.cropRect;
              if (
                Array.isArray(cr) &&
                cr.length === 4 &&
                cr.every(isFiniteNum) &&
                cr[2] > 0 &&
                cr[3] > 0
              ) {
                // Intersect with neatline before emitting evenodd hole so vignettes lying
                // outside (1891 lower border) or extending below (1873 City Hall oval) never
                // create odd-parity drawable windows outside the map neatline.
                const cx0 = Math.max(nx0, cr[0]);
                const cy0 = Math.max(ny0, cr[1]);
                const cx1 = Math.min(nx1, cr[0] + cr[2]);
                const cy1 = Math.min(ny1, cr[1] + cr[3]);
                if (cx1 > cx0 && cy1 > cy0) {
                  ctx.rect(
                    offsetX + cx0 * scale,
                    offsetY + cy0 * scale,
                    (cx1 - cx0) * scale,
                    (cy1 - cy0) * scale
                  );
                  hasCutout = true;
                }
              }
            }
          }
          ctx.clip(hasCutout ? "evenodd" : "nonzero");
        }
        for (const corr of corridors) {
          const isHovC = corr.id === hoveredCorridorId;
          const hasPxTrace =
            corridorPxTraces &&
            typeof corridorPxTraces === "object" &&
            Object.hasOwn(corridorPxTraces, corr.id) &&
            Array.isArray(corridorPxTraces[corr.id]);
          const pxTraceLines = hasPxTrace ? corridorPxTraces[corr.id] : null;
          if (hasPxTrace && pxTraceLines.length === 0) continue;
          const lines = hasPxTrace ? [] : corr.multiCoords || (corr.coords ? [corr.coords] : []);
          ctx.save();
          ctx.strokeStyle = getCorridorColor(corr, isHovC);
          ctx.lineWidth = isHovC ? 4.2 : corr.category.startsWith("waterway") ? 3.0 : 2.0;
          ctx.globalAlpha = isHovC ? 1.0 : 0.8;
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          if (!isHovC && (corr.category === "rail" || corr.waterwayClass === "excavated_modern_cutoff")) {
            ctx.setLineDash([8, 6]);
          }
          if (hasPxTrace) {
            for (const pxLine of pxTraceLines) {
              strokeProjectedPath(ctx, pxLine, scale, offsetX, offsetY);
            }
          } else {
            for (const ln of lines) {
              ctx.beginPath();
              let penDown = false;
              let prevPx = NaN;
              let prevPy = NaN;
              for (let k = 0; k < ln.length; k++) {
                const lng = ln[k][0];
                const lat = ln[k][1];
                if (
                  hasGeoBounds &&
                  (lng < geoBounds[0] - gbPadLng ||
                    lng > geoBounds[2] + gbPadLng ||
                    lat < geoBounds[1] - gbPadLat ||
                    lat > geoBounds[3] + gbPadLat)
                ) {
                  penDown = false;
                  continue;
                }
                const [px, py] = xform.lngLatToImagePx(lng, lat);
                if (!Number.isFinite(px) || !Number.isFinite(py)) {
                  penDown = false;
                  continue;
                }
                if (penDown && Math.hypot(px - prevPx, py - prevPy) > maxJumpPx) {
                  penDown = false;
                }
                const sx = offsetX + px * scale;
                const sy = offsetY + py * scale;
                if (!penDown) {
                  ctx.moveTo(sx, sy);
                  penDown = true;
                } else {
                  ctx.lineTo(sx, sy);
                }
                prevPx = px;
                prevPy = py;
              }
              ctx.stroke();
            }
          }
          ctx.restore();
        }
        ctx.restore();
      }
    }

    // 1b. Optional `Block Numbers (Sanborn)` Lens: Frustum-culled hairline planar polygons + non-overlapping surveyed pill badges
    if (filterState.blockNumbers && bIndex && typeof bIndex.getBlocks === "function") {
      const blocks = bIndex.getBlocks();
      const placedPills = [];
      ctx.save();
      ctx.lineJoin = "round";
      ctx.strokeStyle = "rgba(245, 158, 11, 0.52)";
      ctx.lineWidth = Math.max(0.9, Math.min(1.8, scale * 1.1));
      ctx.beginPath();
      const visibleBlocks = [];
      for (let i = 0; i < blocks.length; i++) {
        const blk = blocks[i];
        const [bx0, by0, bx1, by1] = blk.pxBbox;
        if (bx1 < minPx || bx0 > maxPx || by1 < minPy || by0 > maxPy) continue;
        const outline = getBlockOutlinePx(blk);
        if (!outline || outline.length < MIN_BLOCK_POLYGON_VERTICES) continue;
        visibleBlocks.push(blk);
        ctx.moveTo(offsetX + outline[0][0] * scale, offsetY + outline[0][1] * scale);
        for (let k = 1; k < outline.length; k++) {
          ctx.lineTo(offsetX + outline[k][0] * scale, offsetY + outline[k][1] * scale);
        }
        ctx.closePath();
      }
      if (visibleBlocks.length > 0) ctx.stroke();

      ctx.font = "700 11px 'JetBrains Mono', monospace";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      for (let i = 0; i < visibleBlocks.length; i++) {
        const blk = visibleBlocks[i];
        const badge = formatBlockCanvasBadge(blk);
        if (!badge) continue;
        const center = getBlockCenterPx(blk);
        if (!center) continue;
        const [cx, cy] = center;
        const sx = offsetX + cx * scale;
        const sy = offsetY + cy * scale;
        if (sx < 12 || sx > w - 12 || sy < 12 || sy > h - 12) continue;
        const qScreenW = (blk.pxBbox[2] - blk.pxBbox[0]) * scale;
        const qScreenH = (blk.pxBbox[3] - blk.pxBbox[1]) * scale;
        if (Math.max(qScreenW, qScreenH) < 22) continue;
        const tw = ctx.measureText(badge).width;
        const pillW = tw + 10;
        const pillH = 16;
        const x0 = sx - pillW * 0.5;
        const y0 = sy - pillH * 0.5;
        const x1 = x0 + pillW;
        const y1 = y0 + pillH;
        let overlaps = false;
        for (let p = 0; p < placedPills.length; p++) {
          const prev = placedPills[p];
          if (x0 < prev[2] + 3 && x1 > prev[0] - 3 && y0 < prev[3] + 3 && y1 > prev[1] - 3) {
            overlaps = true;
            break;
          }
        }
        if (overlaps) continue;
        placedPills.push([x0, y0, x1, y1]);
        ctx.fillStyle =
          blk.id === hoveredBlockId ? "rgba(217, 119, 6, 0.96)" : "rgba(24, 30, 38, 0.84)";
        ctx.beginPath();
        ctx.roundRect(x0, y0, pillW, pillH, 4);
        ctx.fill();
        ctx.strokeStyle = "rgba(251, 191, 36, 0.72)";
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.fillStyle = "#fef3c7";
        ctx.fillText(badge, sx, sy + 0.5);
      }
      ctx.restore();
    }

    // 1c. Live Hovered Block Outline & Circular Spyglass Reticle (active even when Block Numbers toggle is OFF)
    if (hoveredBlockId && bIndex && typeof bIndex.getBlockById === "function") {
      const hovBlk = bIndex.getBlockById(hoveredBlockId);
      const hovOutline = getBlockOutlinePx(hovBlk);
      if (hovOutline && hovOutline.length >= MIN_BLOCK_POLYGON_VERTICES) {
        ctx.save();
        ctx.lineJoin = "round";
        ctx.strokeStyle = HOVER_BLOCK_HALO_STROKE;
        ctx.lineWidth = 3.8;
        strokeProjectedPath(ctx, hovOutline, scale, offsetX, offsetY, { close: true });
        ctx.strokeStyle = HOVER_BLOCK_STROKE;
        ctx.lineWidth = 1.8;
        ctx.setLineDash([6, 4]);
        strokeProjectedPath(ctx, hovOutline, scale, offsetX, offsetY, { close: true });
        ctx.restore();
      }
    }

    // 2. `Verified Places` Lens: Zoom-progressive hairline circular targets (or custom polygons) by Tier 1/2/3
    const showVerifiedPlaces = Boolean(filterState.verifiedPlaces);
    if (showVerifiedPlaces && bIndex) {
      const visibleBuildings = bIndex.queryBuildingsInBbox(minPx, minPy, maxPx, maxPy);
      const showDetailTiers = osdZoom >= ZOOM_PROGRESSIVE_DETAIL_THRESHOLD;
      const detailFade = showDetailTiers
        ? Math.min(1, Math.max(0.35, (osdZoom - ZOOM_PROGRESSIVE_DETAIL_THRESHOLD) / 1.4 + 0.35))
        : 0;
      const strokeW = Math.max(1.1, Math.min(2.0, scale * 1.45));
      const tiersToDraw = showDetailTiers ? [3, 2, 1] : [1];

      for (const tier of tiersToDraw) {
        ctx.save();
        ctx.strokeStyle = TIER_STROKE_PALETTE[tier];
        ctx.lineWidth = tier === 1 ? strokeW * 1.3 : strokeW;
        ctx.globalAlpha = tier === 1 ? 0.8 : (tier === 2 ? 0.78 : 0.64) * detailFade;
        ctx.lineJoin = "round";
        ctx.beginPath();
        let count = 0;
        const minR = tier === 1 ? 5.5 : 4.0;
        for (let i = 0; i < visibleBuildings.length; i++) {
          const b = visibleBuildings[i];
          if (b.tier !== tier) continue;
          if (b.id === hoveredBuildingId || b.id === selectedBuildingId) continue;
          if (Array.isArray(b.poly) && b.poly.length >= MIN_POLYGON_VERTICES) {
            const poly = b.poly;
            ctx.moveTo(offsetX + poly[0][0] * scale, offsetY + poly[0][1] * scale);
            for (let k = 1; k < poly.length; k++) {
              ctx.lineTo(offsetX + poly[k][0] * scale, offsetY + poly[k][1] * scale);
            }
            ctx.closePath();
          } else if (Array.isArray(b.px) && b.px.length >= 2) {
            const sx = offsetX + b.px[0] * scale;
            const sy = offsetY + b.px[1] * scale;
            const rScreen = Math.max(minR, (Number(b.rPx) || 16) * scale);
            ctx.moveTo(sx + rScreen, sy);
            ctx.arc(sx, sy, rScreen, 0, Math.PI * 2);
          } else {
            continue;
          }
          count += 1;
        }
        if (count > 0) ctx.stroke();
        ctx.restore();
      }
    }

    // 3. Always-active Selected Building Exterior Halo (zero interior fill!)
    if (selectedBuildingId && bIndex) {
      const selBld = bIndex.getBuildingById(selectedBuildingId);
      if (selBld) {
        ctx.save();
        ctx.lineJoin = "round";
        ctx.strokeStyle = "rgba(255, 251, 235, 0.96)";
        ctx.lineWidth = 6.4;
        strokeBuildingTarget(ctx, selBld, scale, offsetX, offsetY, 8);

        ctx.strokeStyle = SELECTED_CONTOUR_STROKE;
        ctx.lineWidth = 2.8;
        strokeBuildingTarget(ctx, selBld, scale, offsetX, offsetY, 8);
        ctx.restore();
      }
    } else if (selectedSpot) {
      // 3b. Persistent Selected Block & Lot Highlight (for unlabeled block/Sanborn reverse clicks)
      if (selectedSpot.blockId && bIndex && typeof bIndex.getBlockById === "function") {
        const selBlk = bIndex.getBlockById(selectedSpot.blockId);
        const selOutline = getBlockOutlinePx(selBlk);
        if (selOutline && selOutline.length >= MIN_BLOCK_POLYGON_VERTICES) {
          ctx.save();
          ctx.lineJoin = "round";
          ctx.strokeStyle = SELECTED_SPOT_PALETTE.haloStroke;
          ctx.lineWidth = 4.6;
          strokeProjectedPath(ctx, selOutline, scale, offsetX, offsetY, { close: true });
          ctx.strokeStyle = SELECTED_SPOT_PALETTE.stroke;
          ctx.lineWidth = 2.4;
          strokeProjectedPath(ctx, selOutline, scale, offsetX, offsetY, { close: true });
          ctx.restore();
        }
      }
      if (
        Array.isArray(selectedSpot.px) &&
        Number.isFinite(selectedSpot.px[0]) &&
        Number.isFinite(selectedSpot.px[1])
      ) {
        const rx = offsetX + selectedSpot.px[0] * scale;
        const ry = offsetY + selectedSpot.px[1] * scale;
        if (rx >= -28 && rx <= w + 28 && ry >= -28 && ry <= h + 28) {
          ctx.save();
          ctx.beginPath();
          ctx.arc(rx, ry, 15, 0, Math.PI * 2);
          ctx.fillStyle = SELECTED_SPOT_PALETTE.ringFill;
          ctx.fill();
          ctx.strokeStyle = SELECTED_SPOT_PALETTE.ringHalo;
          ctx.lineWidth = 4.6;
          ctx.stroke();
          ctx.strokeStyle = SELECTED_SPOT_PALETTE.stroke;
          ctx.lineWidth = 2.6;
          ctx.stroke();

          ctx.beginPath();
          ctx.arc(rx, ry, 3.8, 0, Math.PI * 2);
          ctx.fillStyle = SELECTED_SPOT_PALETTE.dotFill;
          ctx.fill();
          ctx.strokeStyle = SELECTED_SPOT_PALETTE.dotStroke;
          ctx.lineWidth = 1.8;
          ctx.stroke();
          ctx.restore();
        }
      }
    }

    // 4. Always-active Hovered Building Luminous Exterior Halo (zero interior wash!)
    if (hoveredBuildingId && hoveredBuildingId !== selectedBuildingId && bIndex) {
      const hovBld = bIndex.getBuildingById(hoveredBuildingId);
      if (hovBld) {
        ctx.save();
        ctx.lineJoin = "round";
        ctx.strokeStyle = "rgba(255, 253, 240, 0.94)";
        ctx.lineWidth = 5.4;
        strokeBuildingTarget(ctx, hovBld, scale, offsetX, offsetY, 7);

        ctx.strokeStyle = HOVER_TIER_PALETTE[hovBld.tier] || HOVER_TIER_PALETTE[3];
        ctx.lineWidth = 2.3;
        strokeBuildingTarget(ctx, hovBld, scale, offsetX, offsetY, 7);
        ctx.restore();
      }
    }

    // 4b. Unlabeled-Spot Circular Hover Reticle (clean Spyglass pointer feedback)
    if (
      Array.isArray(hoverReticlePx) &&
      Number.isFinite(hoverReticlePx[0]) &&
      Number.isFinite(hoverReticlePx[1]) &&
      !hoveredBuildingId
    ) {
      const rx = offsetX + hoverReticlePx[0] * scale;
      const ry = offsetY + hoverReticlePx[1] * scale;
      if (rx >= -20 && rx <= w + 20 && ry >= -20 && ry <= h + 20) {
        ctx.save();
        ctx.beginPath();
        ctx.arc(rx, ry, 11, 0, Math.PI * 2);
        ctx.strokeStyle = "rgba(255, 251, 235, 0.92)";
        ctx.lineWidth = 3.4;
        ctx.stroke();
        ctx.strokeStyle = "#d97706";
        ctx.lineWidth = 1.8;
        ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.beginPath();
        ctx.arc(rx, ry, 2.4, 0, Math.PI * 2);
        ctx.fillStyle = "#d97706";
        ctx.fill();
        ctx.restore();
      }
    }

    // 5. Active `Curate` Draft Circle or Custom Polygon & Draggable Vertex Handles
    const curateState = getCurateOverlayState ? getCurateOverlayState() : null;
    if (curateState && curateState.draftCircle && Array.isArray(curateState.draftCircle.px)) {
      const sx = offsetX + curateState.draftCircle.px[0] * scale;
      const sy = offsetY + curateState.draftCircle.px[1] * scale;
      const rScreen = Math.max(8, (Number(curateState.draftCircle.rPx) || 18) * scale);
      ctx.save();
      ctx.strokeStyle = "rgba(255, 255, 255, 0.9)";
      ctx.lineWidth = 5;
      ctx.beginPath();
      ctx.arc(sx, sy, rScreen, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = "#059669";
      ctx.lineWidth = 2.6;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.arc(sx, sy, rScreen, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = "#059669";
      ctx.beginPath();
      ctx.arc(sx, sy, 3.5, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    if (curateState && Array.isArray(curateState.draftPoly) && curateState.draftPoly.length > 0) {
      const pts = curateState.draftPoly;
      ctx.save();
      ctx.strokeStyle = "#059669";
      ctx.lineWidth = 2.6;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      for (let i = 0; i < pts.length; i++) {
        const sx = offsetX + pts[i][0] * scale;
        const sy = offsetY + pts[i][1] * scale;
        if (i === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      if (pts.length >= 3) ctx.closePath();
      ctx.stroke();
      ctx.setLineDash([]);

      for (let i = 0; i < pts.length; i++) {
        const sx = offsetX + pts[i][0] * scale;
        const sy = offsetY + pts[i][1] * scale;
        ctx.fillStyle = i === curateState.activeVertexIndex ? "#f59e0b" : "#ffffff";
        ctx.strokeStyle = "#065f46";
        ctx.lineWidth = 2.2;
        ctx.beginPath();
        ctx.arc(sx, sy, 5.5, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();
      }
      ctx.restore();
    }

    ctx.restore();
  }

  function applySelectionUpdate({ buildingId = selectedBuildingId, spot = selectedSpot } = {}) {
    const nextId = buildingId || null;
    const nextSpot = nextId ? null : normalizeSelectedSpot(spot);
    if (selectedBuildingId === nextId && selectedSpotsEqual(selectedSpot, nextSpot)) return false;
    selectedBuildingId = nextId;
    selectedSpot = nextSpot;
    return true;
  }

  return {
    render,
    getDebugState: () => ({
      hoveredBuildingId,
      selectedBuildingId,
      selectedSpot: selectedSpot
        ? {
            blockId: selectedSpot.blockId || null,
            px: Array.isArray(selectedSpot.px) ? [selectedSpot.px[0], selectedSpot.px[1]] : null,
          }
        : null,
      hoveredStreetId,
      hoveredCorridorId,
      hoveredBlockId,
      hoverReticlePx: hoverReticlePx ? [hoverReticlePx[0], hoverReticlePx[1]] : null,
    }),
    setHoverState({ buildingId = null, streetId = null, blockId = null, reticlePx = null } = {}) {
      const nextBld = buildingId || null;
      const nextSt = nextBld ? null : streetId || null;
      const nextBlk = nextBld || nextSt ? null : blockId || null;
      const nextRet =
        nextBld ||
        nextSt ||
        !Array.isArray(reticlePx) ||
        !Number.isFinite(reticlePx[0]) ||
        !Number.isFinite(reticlePx[1])
          ? null
          : [Math.round(reticlePx[0]), Math.round(reticlePx[1])];
      const retChanged =
        (hoverReticlePx === null) !== (nextRet === null) ||
        (nextRet !== null && (hoverReticlePx[0] !== nextRet[0] || hoverReticlePx[1] !== nextRet[1]));
      if (
        hoveredBuildingId === nextBld &&
        hoveredStreetId === nextSt &&
        hoveredBlockId === nextBlk &&
        !retChanged
      ) {
        return;
      }
      hoveredBuildingId = nextBld;
      hoveredStreetId = nextSt;
      hoveredBlockId = nextBlk;
      hoverReticlePx = nextRet;
      render();
    },
    setSelectedBuilding(id) {
      if (applySelectionUpdate({ buildingId: id, spot: id ? null : selectedSpot })) {
        render();
      }
    },
    setSelectedSpot(spot) {
      const nextSpot = normalizeSelectedSpot(spot);
      if (applySelectionUpdate({ buildingId: nextSpot ? null : selectedBuildingId, spot: nextSpot })) {
        render();
      }
    },
    setSelectionState({ buildingId = null, spot = null, streetId = null, corridorId = null } = {}) {
      let dirty = applySelectionUpdate({ buildingId, spot });
      const nextSt = streetId || null;
      const nextCorr = corridorId || null;
      if (
        hoveredBuildingId !== null ||
        hoveredStreetId !== nextSt ||
        hoveredBlockId !== null ||
        hoverReticlePx !== null
      ) {
        hoveredBuildingId = null;
        hoveredStreetId = nextSt;
        hoveredBlockId = null;
        hoverReticlePx = null;
        dirty = true;
      }
      if (hoveredCorridorId !== nextCorr) {
        hoveredCorridorId = nextCorr;
        dirty = true;
      }
      if (dirty) render();
    },
    setHoveredCorridor(id) {
      if (hoveredCorridorId !== id) {
        hoveredCorridorId = id;
        render();
      }
    },
    clearHoverOverlay() {
      this.setHoverState({});
    },
  };
}
