/**
 * Panorama Houston V5.0 Main Orchestrator (Street-First Planar Arrangement, Block-First, Verified Circular Places).
 *
 * Architectural Contracts:
 * - Boots by default into 100% full-screen `<eraYear> Explorer` mode (`#left-pane` fills `#split-stage`;
 *   `#right-pane` and `#split-divider` remain hidden, and both `lazySanborn` and `lazySkyline`
 *   remain unmounted until `Compare Sanborn` / `#view=sanborn` or `Compare 2026` / `#view=split`
 *   is activated).
 * - Pairs `buildingIndex` (`128x128 px` spatial hash over verified circular places `px + rPx`,
 *   optional legacy/curated custom polygons `poly`, zoom-progressive disclosure at `3.8x`,
 *   exact planar block polygons `polygonPx` + convex bilinear `quadPx` across all era districts,
 *   and verified street polylines) with `sanbornIndex` (georeferenced multi-edition 1885/1890/
 *   1896/1907 Sanborn Fire Insurance Atlas sheets + multi-edition Sanborn `SPECIALS`, canonical
 *   `[NW, NE, SE, SW]` bilinear lot projection, aspect-locked IIIF dossier crops, and tight
 *   reverse-click routing to the honest Block & Spot Inspector).
 * - Routes `#right-pane` pointer/wheel gestures and synchronized circular hover reticles strictly to
 *   the active right-pane host (`"sanborn"` vs `"skyline"`).
 */

import { installOpaqueOriginWorkerShim } from "./shim/opaqueOriginWorkerShim.js";
import { createSandboxAdapter } from "./shim/sandboxAdapter.js";
import { createCalibrationSession } from "./math/tpsSolver.js";
import { createSpatialIndex, isBuildingStandingInEra } from "./math/spatialIndex.js";
import {
  createBuildingIndex,
  createLatticeCoordinateTransform,
  formatBlockStreetsSlash,
  formatStreetDisplayLabel,
  getBlockCenterPx,
  getBlockDisplayLabel,
  getPolylineMidpointPx,
  getQuadCenter,
  isSanbornOccupancyMatched,
  pruneOrphanedCurationOverrides,
  resolveStreetNames,
} from "./math/buildingIndex.js";
import { UNNAMED_STREET_FALLBACK } from "./math/schemaCatalogs.js";
import {
  REVERSE_SANBORN_FRAMING,
  planReverseSanbornFraming,
} from "./math/paneViewportMath.js";
import { createSanbornIndex, normalizeSanbornYear } from "./math/sanbornIndex.js";
import {
  DEFAULT_BASE_MAP_ZOOM,
  DEFAULT_BASE_OSD_ZOOM,
  createCameraSyncController,
  extractHashFromChangeEvent,
} from "./sync/cameraSync.js";
import {
  DEFAULT_ERA_ID,
  createEraLifecycleManager,
} from "./sync/eraTransition.js";
import {
  createHotspotPinElement,
  createOsdController,
} from "./lithograph/osdController.js";
import {
  ZOOM_PROGRESSIVE_DETAIL_THRESHOLD,
  createRibbonCanvasController,
} from "./lithograph/ribbonCanvas.js";
import { createSanbornController } from "./sanborn/sanbornController.js";
import { createLazySanbornHost } from "./sanborn/lazySanbornHost.js";
import { createSkylineController } from "./skyline/skylineController.js";
import { createLazySkylineHost } from "./skyline/lazySkylineHost.js";
import {
  getTierProvenanceMeta,
  createInspectorCard,
} from "./ui/inspectorCard.js";
import {
  createSearchIndex,
  mountSearchController,
  resolveHotspotByIdOrSlug,
} from "./ui/searchController.js";
import { createCalibrationStudio } from "./ui/calibrationStudio.js";
import {
  createCurationController,
  loadCurationOverrides,
  saveCurationOverrides,
} from "./ui/curationController.js";
import {
  PANE_UI_CHROME_SELECTOR,
  createCursorSafeTooltipController,
  measurePaneUnobstructedViewport,
} from "./ui/paneFocalLayout.js";
import {
  createSplitStageController,
  mountExploreJumpStrip,
} from "./ui/stageLayoutController.js";
import {
  applyOfflineManifestToPacks,
  createOfflineIiifCropResolver,
  getOfflineAssetManifest,
  resolveOfflineSkylineConfig,
} from "./ui/offlineAssets.js";
import { createDirectImageCropper } from "./ui/directImageCropper.js";
import {
  populateSanbornYearSelect,
  syncEraChromeAndControls,
} from "./ui/eraChrome.js";

installOpaqueOriginWorkerShim(globalThis);

async function fetchJson(url, { signal } = {}) {
  const res = signal ? await fetch(url, { signal }) : await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to load ${url}: HTTP ${res.status}`);
  }
  return res.json();
}

export const ERA_MANIFEST_REGISTRY = Object.freeze({
  "1873": {
    manifestUrl: "public/data/eras/1873_koch.json",
    latticeUrl: "public/data/eras/1873_street_lattice.json",
    buildingsUrl: "public/data/eras/1873_buildings.json",
    sanbornUrl: "public/data/eras/1873_sanborn_atlas.json",
  },
  "1891": {
    manifestUrl: "public/data/eras/1891_westyard.json",
    latticeUrl: "public/data/eras/1891_street_lattice.json",
    buildingsUrl: "public/data/eras/1891_buildings.json",
    sanbornUrl: "public/data/eras/1891_sanborn_atlas.json",
  },
  "1912": {
    manifestUrl: "public/data/eras/1912_hopkins_motter.json",
    latticeUrl: "public/data/eras/1912_street_lattice.json",
    buildingsUrl: "public/data/eras/1912_buildings.json",
    sanbornUrl: "public/data/eras/1912_sanborn_atlas.json",
  },
});

async function mountPanoramaEraSession({
  eraId,
  eraPacks,
  bridgeData,
  sandbox,
  writeHash = null,
  offlineManifest = null,
  offlineCropResolver = null,
  initialParsedHash = null,
}) {
  const { eraManifest, streetLattice, buildingsPack, sanbornAtlas } = eraPacks;
  const { lostFc, corridorsPack, coreContext } = bridgeData;
  let currentBuildingsFc =
    bridgeData.buildingsFc && Array.isArray(bridgeData.buildingsFc.features)
      ? bridgeData.buildingsFc
      : { type: "FeatureCollection", features: [] };
  let buildingsFcHydrated =
    typeof bridgeData.isBuildingsFcLoaded === "function"
      ? Boolean(bridgeData.isBuildingsFcLoaded())
      : currentBuildingsFc.features.length > 0;

  const offlineMode = Boolean(offlineManifest);
  if (offlineManifest) {
    applyOfflineManifestToPacks({ eraManifest, sanbornAtlas, manifest: offlineManifest });
  }
  const resolveOfflineImageUrl = offlineCropResolver
    ? (url) => offlineCropResolver.resolveUrl(url)
    : null;
  const resolvedOfflineSkyline = resolveOfflineSkylineConfig(offlineManifest?.skyline);

  const resolvedEraId = eraManifest.id || eraId;
  const eraYear = eraManifest.year || Number(resolvedEraId) || 1891;
  const allCorridors = corridorsPack.corridors || [];
  const [NX0, NY0, NX1, NY1] = eraManifest.panoramaNeatline;

  const baseBuildingIds = new Set(
    (Array.isArray(buildingsPack?.buildings) ? buildingsPack.buildings : [])
      .map((b) => b?.id)
      .filter(Boolean)
  );
  const rawLoadedOverrides = loadCurationOverrides(sandbox, resolvedEraId);
  const { cleaned: initialOverrides, prunedCount: prunedOnBoot } = pruneOrphanedCurationOverrides(
    rawLoadedOverrides,
    baseBuildingIds
  );
  if (prunedOnBoot > 0) {
    saveCurationOverrides(sandbox, resolvedEraId, initialOverrides);
  }
  let buildingIndex = createBuildingIndex({
    buildingsPack,
    streetLattice,
    imageSize: eraManifest.imageSize,
    overrides: initialOverrides,
  });

  const artistBearingDeg = Number.isFinite(eraManifest.artistCamera?.bearing)
    ? Number(eraManifest.artistCamera.bearing)
    : 168;

  const calibrationSession = createCalibrationSession(eraManifest.gcps, {
    neatline: eraManifest.panoramaNeatline,
  });

  const getUnifiedTransform = () =>
    createLatticeCoordinateTransform({
      buildingIndex,
      fallbackTransform: calibrationSession.getTransform(),
    });

  let sanbornIndex = createSanbornIndex({
    sanbornAtlas,
    streetLattice,
    buildingIndex,
    coordinateTransform: getUnifiedTransform(),
    artistBearingDeg,
    eraYear,
  });

  const drawnCountBadgeEl = document.getElementById("drawn-building-count-badge");
  const refreshCountBadge = () => {
    if (drawnCountBadgeEl) {
      drawnCountBadgeEl.textContent = buildingIndex.getBuildingCount().toLocaleString();
    }
  };
  refreshCountBadge();

  const survivorCountEl = document.getElementById("survivor-count-badge");
  const refreshSurvivorCountBadge = () => {
    if (!survivorCountEl) return;
    if (buildingsFcHydrated) {
      const survivorCount = (currentBuildingsFc.features || []).filter((f) =>
        isBuildingStandingInEra(f.properties, eraYear)
      ).length;
      survivorCountEl.textContent = String(survivorCount);
      return;
    }
    const precomputed = coreContext?.building_survivor_counts?.[String(eraYear)];
    if (Number.isFinite(Number(precomputed))) {
      survivorCountEl.textContent = String(Number(precomputed));
    } else {
      survivorCountEl.textContent = "0";
    }
  };
  refreshSurvivorCountBadge();

  const spatialIndex = createSpatialIndex({
    buildingsFc: currentBuildingsFc,
    lostFc,
    wards: coreContext.wards_1896 || [],
  });

  const makeSearchIndex = () =>
    createSearchIndex({
      eraManifest,
      buildings: buildingIndex.getBuildings(),
      streets: buildingIndex.getStreets(),
      streetLattice,
      corridors: allCorridors,
      buildingsFc: currentBuildingsFc,
      lostFc,
      sanbornAtlas,
      typologyCatalog: buildingsPack.typologyCatalog,
      occupancyCatalog: buildingsPack.occupancyCatalog,
      complexCatalog: buildingsPack.complexCatalog,
    });
  let searchIndex = makeSearchIndex();

  const filterState = {
    verifiedPlaces: true,
    streetGrid: false,
    blockNumbers: false,
    surviving: true,
    changed: true,
    water: true,
    showModernCutoffsOn1891: false,
    rail: true,
  };

  const VERIFIED_HIT_SCREEN_PAD_PX = 6;

  function getVerifiedHitTestOptions(minScreenPadPx = VERIFIED_HIT_SCREEN_PAD_PX) {
    if (!filterState.verifiedPlaces) {
      return { enabled: false, padPx: 0, maxTier: 0 };
    }
    const vp = osdController?.getViewportTransform?.();
    const scale = Number(vp?.scale) || 0.25;
    const osdZoom = Number(vp?.osdZoom) || DEFAULT_BASE_OSD_ZOOM;
    const padPx = Math.min(24, Math.max(4, minScreenPadPx / Math.max(scale, 0.08)));
    const maxTier = osdZoom < ZOOM_PROGRESSIVE_DETAIL_THRESHOLD ? 1 : 3;
    return { enabled: true, padPx, maxTier };
  }

  function filteredSkylineCorridors() {
    if (!filterState.streetGrid) return [];
    return allCorridors.filter((c) => {
      if (c.category === "surviving" || c.category === "streetcar") return filterState.surviving;
      if (c.category === "renamed" || c.category === "vanished") return filterState.changed;
      if (c.category.startsWith("waterway")) return filterState.water;
      if (c.category === "rail") return filterState.rail;
      return true;
    });
  }

  const mapContainerEl = document.getElementById("map-3d");
  const leftPaneEl = document.getElementById("left-pane");
  const rightPaneEl = document.getElementById("right-pane");
  const splitStageEl = document.getElementById("split-stage");
  const sanbornWrapEl = document.getElementById("right-pane-sanborn-wrap");
  const skylineWrapEl = document.getElementById("right-pane-skyline-wrap");
  const btnCompareSanborn = document.getElementById("btn-compare-sanborn");
  const btnCompare2026 = document.getElementById("btn-compare-2026");
  const sanbornYearSelectEl = document.getElementById("sanborn-year-select");
  const btnSanbornRotate = document.getElementById("btn-sanborn-rotate");
  const btnSanbornOpenLoc = document.getElementById("btn-sanborn-open-loc");
  const sanbornPaneYearEl = document.getElementById("sanborn-pane-year");
  const sanbornSheetReadoutEl = document.getElementById("sanborn-sheet-readout");
  const mapReticleEl = document.getElementById("map-reticle");
  const mapReticleTagEl = document.getElementById("map-reticle-tag");
  const osdReticleEl = document.getElementById("osd-reticle");
  const osdReticleTagEl = document.getElementById("osd-reticle-tag");

  const forceCanvas =
    new URLSearchParams(globalThis.location?.search || "").get("renderer") === "canvas";

  let is3dArtistAngle = true;
  let pinsVisible = false;
  let cameraSync = null;
  let ribbonCanvas = null;
  let calibStudio = null;
  let curationController = null;
  let stageLayout = null;
  let inspector = null;
  let osdController = null;
  let jumpStrip = { highlightJumpChip() {} };

  function formatSanbornYearSelectValue(yr) {
    const norm = normalizeSanbornYear(yr, sanbornIndex.getEditionYears());
    return norm !== null ? String(norm) : "auto";
  }

  function syncSanbornHeaderControls({ sheet, year, preferredYear, isMatchedAngle }) {
    const yr = Number(year) || sanbornIndex.getDefaultYear();
    const prefVal = formatSanbornYearSelectValue(preferredYear);
    if (sanbornPaneYearEl) sanbornPaneYearEl.textContent = String(yr);
    if (sanbornYearSelectEl && sanbornYearSelectEl.value !== prefVal) {
      sanbornYearSelectEl.value = prefVal;
    }
    if (btnSanbornRotate) {
      btnSanbornRotate.classList.toggle("active", Boolean(isMatchedAngle));
      btnSanbornRotate.textContent = isMatchedAngle ? "Upright 0\u00b0" : "Match Angle";
    }
    if (btnSanbornOpenLoc && sheet?.locUrl) {
      btnSanbornOpenLoc.href = sheet.locUrl;
    }
  }

  let activeOsdReticle = null; // { px, py, tag }

  function renderOsdReticle() {
    if (!osdReticleEl || !activeOsdReticle || !stageLayout?.isSplitActive?.()) {
      if (osdReticleEl) osdReticleEl.style.display = "none";
      return;
    }
    const { px, py, tag } = activeOsdReticle;
    if (px < NX0 || px > NX1 || py < NY0 || py > NY1) {
      osdReticleEl.style.display = "none";
      return;
    }
    const osdScr = osdController?.pixelToScreen?.(px, py);
    if (
      osdScr &&
      osdScr.x >= 0 &&
      osdScr.x <= leftPaneEl.clientWidth &&
      osdScr.y >= 0 &&
      osdScr.y <= leftPaneEl.clientHeight
    ) {
      osdReticleEl.style.display = "block";
      osdReticleEl.style.left = `${osdScr.x}px`;
      osdReticleEl.style.top = `${osdScr.y}px`;
      if (osdReticleTagEl) osdReticleTagEl.textContent = tag;
    } else {
      osdReticleEl.style.display = "none";
    }
  }

  function clearOsdReticle() {
    activeOsdReticle = null;
    if (osdReticleEl) osdReticleEl.style.display = "none";
  }

  function clearAllReticles() {
    if (mapReticleEl) mapReticleEl.style.display = "none";
    clearOsdReticle();
  }

  function updateOsdReticleAtPx(px, py, tagText) {
    if (!Number.isFinite(px) || !Number.isFinite(py)) {
      clearOsdReticle();
      return;
    }
    activeOsdReticle = { px, py, tag: tagText || `${eraYear} Spot` };
    renderOsdReticle();
  }

  const lazySanborn = createLazySanbornHost(
    ({ initialPreferredYear, initialMatchAngle }) =>
      createSanbornController({
        containerId: "sanborn-osd-viewer",
        overlayCanvasId: "sanborn-overlay-canvas",
        badgeEl: sanbornSheetReadoutEl,
        statusEl: document.getElementById("sanborn-load-status"),
        quadQualityEl: document.getElementById("sanborn-quad-quality-badge"),
        getSanbornIndex: () => sanbornIndex,
        getBuildingIndex: () => buildingIndex,
        eraYear,
        artistBearingDeg,
        initialPreferredYear,
        initialMatchAngle,
        onViewportTick: () => cameraSync?.onSanbornViewportTick(),
        onAnimationFinish: () => cameraSync?.notifySanbornAnimationFinish(),
        onSheetMetaChange: (meta) => syncSanbornHeaderControls(meta),
        getFocalViewport: () =>
          measurePaneUnobstructedViewport(sanbornWrapEl || document.getElementById("right-pane")),
      onSelectFromSanborn: ({ px, py, building, special = null }) => {
        clearOsdReticle();
        showMicroTooltip(null, null, 0, 0);
        const hasFiniteBldPx =
          Array.isArray(building?.px) &&
          Number.isFinite(building.px[0]) &&
          Number.isFinite(building.px[1]);
        const hasFiniteHitPx = Number.isFinite(px) && Number.isFinite(py);
        if (!hasFiniteBldPx && !hasFiniteHitPx) {
          // Unpaired Sanborn-only custom block without a tight Special/sPt anchor: keep the
          // Sanborn polygon highlighted and leave the 1891 bird's-eye camera steady.
          return;
        }
        // Evaluate visibility and zoom lazily AFTER inspector.show*() synchronously docks
        // the split rail and resizes #left-pane, so edge targets pan cleanly into view.
        const resolveReverseFraming = () => {
          const curOsdZoom = osdController.osdPort.getZoom();
          const targetPx = hasFiniteBldPx ? building.px[0] : px;
          const targetPy = hasFiniteBldPx ? building.px[1] : py;
          if (!Number.isFinite(targetPx) || !Number.isFinite(targetPy)) {
            return null;
          }
          const alreadyVisible = osdController.isMasterPxVisibleUnobstructed(
            targetPx,
            targetPy,
            REVERSE_SANBORN_FRAMING.visibleMarginPx
          );
          return planReverseSanbornFraming({
            curOsdZoom,
            alreadyVisible,
            hasBuilding: Boolean(building),
          });
        };
        if (building && hasFiniteBldPx) {
          selectDrawnBuilding(building, {
            framing: resolveReverseFraming,
            skipSanbornFocus: true,
          });
          return;
        }
        if (!hasFiniteHitPx) return;
        const [lng, lat] =
          Array.isArray(special?.lngLat) && special.lngLat.length >= 2
            ? [Number(special.lngLat[0]), Number(special.lngLat[1])]
            : getUnifiedTransform().imagePxToLngLat(px, py);
        const blkHit = buildingIndex.findBlockAtPx(px, py);
        inspectSpot({
          lng,
          lat,
          px,
          py,
          block: blkHit?.block || null,
          sanbornSpecialOverride: special || null,
          framing: resolveReverseFraming,
          skipSanbornFocus: true,
          preserveSanbornSelection: true,
        });
      },
      onHoverFromSanborn: ({ px, py, blockId = "", sanbornBlockLabel = "", building, special = null }) => {
        if (!stageLayout?.isSanbornActive() || !osdController?.osdPort?.isReady()) return;
        if (!Number.isFinite(px) || !Number.isFinite(py)) {
          ribbonCanvas?.clearHoverOverlay();
          clearOsdReticle();
          return;
        }
        if (building) {
          ribbonCanvas?.setHoverState({ buildingId: building.id });
        } else {
          ribbonCanvas?.setHoverState({ blockId: blockId || null, reticlePx: [px, py] });
        }
        const blkObj = blockId ? buildingIndex.getBlockById(blockId) : null;
        const blkTag =
          sanbornBlockLabel ||
          getBlockDisplayLabel(blkObj, { includeWardFallback: true }) ||
          `${eraYear} Lot`;
        updateOsdReticleAtPx(
          px,
          py,
          building ? building.title : special ? special.title : blkTag
        );
      },
      onHoverLeave: () => {
        ribbonCanvas?.clearHoverOverlay();
        clearOsdReticle();
      },
    }),
    {
      getDefaultYear: () => sanbornIndex.getDefaultYear(),
      getEditionYears: () => sanbornIndex.getEditionYears(),
    }
  );

  const skylineStatusEl = document.getElementById("skyline-load-status");
  let sessionDestroyed = false;
  let searchController = null;
  const searchInputEl = document.getElementById("search-input");
  const searchDropdownEl = document.getElementById("search-dropdown");

  function setSkylineLoadStatus(message, { isError = false } = {}) {
    if (!skylineStatusEl) return;
    skylineStatusEl.replaceChildren();
    if (!message) {
      skylineStatusEl.hidden = true;
      return;
    }
    skylineStatusEl.hidden = false;
    const span = document.createElement("span");
    span.textContent = message;
    skylineStatusEl.appendChild(span);
    if (isError) {
      const retryBtn = document.createElement("button");
      retryBtn.type = "button";
      retryBtn.className = "sanborn-retry-btn";
      retryBtn.textContent = "Retry";
      retryBtn.addEventListener("click", () => {
        ensureBuildingsFcLoaded({ showStatus: true }).catch(() => {});
      });
      skylineStatusEl.appendChild(retryBtn);
    }
  }

  function ensureBuildingsFcLoaded({ showStatus = false } = {}) {
    if (buildingsFcHydrated || typeof bridgeData.loadBuildingsFc !== "function") {
      setSkylineLoadStatus("");
      return Promise.resolve(currentBuildingsFc);
    }
    if (showStatus) {
      setSkylineLoadStatus("Loading 2026 3D skyline footprints...");
    }
    return bridgeData
      .loadBuildingsFc()
      .then((fc) => {
        if (sessionDestroyed) return fc;
        currentBuildingsFc =
          fc && Array.isArray(fc.features) ? fc : { type: "FeatureCollection", features: [] };
        buildingsFcHydrated = true;
        spatialIndex.setBuildingsFc(currentBuildingsFc);
        refreshSurvivorCountBadge();
        searchIndex = makeSearchIndex();
        lazySkyline.setBuildingsFc(currentBuildingsFc);
        setSkylineLoadStatus("");
        if (inspector?.isOpen?.()) {
          inspector.refresh?.();
        }
        if (searchDropdownEl?.classList?.contains?.("open") && searchInputEl?.value?.trim()) {
          searchController?.runQuery?.(searchInputEl.value);
        }
        return currentBuildingsFc;
      })
      .catch((err) => {
        if (!sessionDestroyed && showStatus) {
          setSkylineLoadStatus("2026 building footprints failed to load.", { isError: true });
        }
        console.error("[Panorama Houston] Lazy buildings GeoJSON load failed:", err);
        return currentBuildingsFc;
      });
  }

  const lazySkyline = createLazySkylineHost(() => {
    ensureBuildingsFcLoaded({ showStatus: true }).catch(() => {});
    return createSkylineController(mapContainerEl, {
      eraYear,
      artistCamera: eraManifest.artistCamera,
      buildingsFc: currentBuildingsFc,
      lostFc,
      initialCorridors: filteredSkylineCorridors(),
      forceCanvasFallback: forceCanvas,
      offlineSkyline: resolvedOfflineSkyline,
      getFocalViewport: () =>
        measurePaneUnobstructedViewport(skylineWrapEl || document.getElementById("right-pane")),
    });
  });

  function applySelectionHighlights({
    chipId = null,
    buildingId = null,
    selectedSpot = null,
    streetId = null,
    corridorId = null,
    preserveSanbornSelection = false,
  } = {}) {
    jumpStrip.highlightJumpChip(chipId);
    ribbonCanvas?.setSelectionState({
      buildingId,
      spot: buildingId ? null : selectedSpot,
      streetId,
      corridorId,
    });
    lazySkyline.setHoveredCorridor(corridorId);
    if (!buildingId && !chipId && !preserveSanbornSelection) {
      lazySanborn.clearSelection();
    }
  }

  const UNOBSTRUCTED_MARGIN_PX = 24;

  function syncOverlayLayoutState() {
    if (stageLayout?.isSplitActive?.()) {
      osdController?.resize?.();
      stageLayout?.resizeActiveRightPane?.();
      ribbonCanvas?.render?.();
    }
    jumpStrip?.updateScrollCues?.();
    renderOsdReticle();
    cameraSync?.noteOverlayLayoutShift?.();
  }

  const appAbort = new AbortController();
  const winSignal = appAbort.signal;

  const directImageCropper =
    !offlineMode && !eraManifest.iiifBaseUrl && eraManifest.masterImageUrl
      ? createDirectImageCropper({
          eraManifest,
          getLiveCanvasCrop: (cropRect, outW, outH) =>
            osdController?.captureCanvasCropDataUrl?.(cropRect, outW, outH) || null,
          signal: winSignal,
        })
      : null;

  const panoramaCropProvider = offlineMode ? offlineCropResolver : directImageCropper;

  inspector = createInspectorCard({
    cardEl: document.getElementById("context-card"),
    eraManifest,
    coreContext,
    bayouExplainer: corridorsPack.bayou_explainer,
    spatialIndex,
    getSanbornIndex: () => sanbornIndex,
    resolveImageUrl: resolveOfflineImageUrl,
    panoramaCropProvider,
    getLocalPanoramaCrop: (cropRect) => osdController?.captureCanvasCropDataUrl?.(cropRect) || null,
    onLayoutStateChanged: ({ open } = {}) => {
      if (open && !buildingsFcHydrated) {
        ensureBuildingsFcLoaded({ showStatus: false }).catch(() => {});
      }
      syncOverlayLayoutState();
    },
    onClose: () => {
      clearOsdReticle();
      applySelectionHighlights();
      cameraSync?.setActiveSelection(
        { bld: null, spot: null, special: null, blockId: null, corridor: null, vignette: null },
        { lngLat: null, immediateHash: true }
      );
    },
    onEditBuilding: (bld) => curationController?.openForBuilding(bld),
    onSelectBuilding: (bld, opts) =>
      selectDrawnBuilding(bld, opts || { fly: false, preserveZoom: true }),
    onCompareSanborn: ({ building, year, vm }) => {
      const prefYr = normalizeSanbornYear(year, sanbornIndex.getEditionYears());
      const rawTarget =
        vm?.sanbornTarget ||
        (building
          ? {
              bldId: building.id,
              spotId: building.spotId || null,
              px: building.px[0],
              py: building.px[1],
            }
          : null);
      const explicitTarget = rawTarget
        ? {
            ...rawTarget,
            isSpotSelection: Boolean(
              rawTarget.isSpotSelection ||
                (!rawTarget.bldId && !rawTarget.spotId && !rawTarget.specialId)
            ),
          }
        : null;
      activateSplitComparison("sanborn", { explicitTarget, preferredYear: prefYr });
    },
    onSelectSanbornYear: (yr) => {
      const normYr = normalizeSanbornYear(yr, sanbornIndex.getEditionYears());
      const prefVal = formatSanbornYearSelectValue(normYr);
      if (sanbornYearSelectEl && sanbornYearSelectEl.value !== prefVal) {
        sanbornYearSelectEl.value = prefVal;
      }
      cameraSync?.setSanbornPrefs({ year: normYr }, { updateHash: stageLayout?.isSanbornActive() });
    },
  });

  const showMicroTooltip = createCursorSafeTooltipController({
    tipEl: document.getElementById("osd-corridor-tip"),
    titleEl: document.getElementById("osd-tip-title"),
    subEl: document.getElementById("osd-tip-sub"),
    paneEl: leftPaneEl,
    signal: winSignal,
  });

  osdController = createOsdController({
    containerId: "osd-viewer",
    eraManifest,
    offlineMode,
    initialPinsVisible: false,
    getFocalViewport: () => measurePaneUnobstructedViewport(leftPaneEl),
    onViewportTick: (reason) => {
      ribbonCanvas?.render();
      renderOsdReticle();
      if (reason !== "redraw" && !stageLayout?.isDraggingDivider?.()) {
        cameraSync?.onOsdViewportTick();
      }
    },
    onAnimationFinish: () => cameraSync?.notifyOsdAnimationFinish(),
    onSelectHotspot: (h, _fly, opts) => {
      selectHotspot(h, false, { preserveZoom: opts?.preserveZoom !== false });
    },
    onSelectVignette: (vig, fly, opts) => selectVignette(vig, fly, opts),
    onCuratePointerEvent: (type, payload) =>
      curationController ? curationController.handlePointerEvent(type, payload) : false,
    onNeatlineClick: ({ px, py }) => {
      showMicroTooltip(null, null, 0, 0);
      if (calibStudio?.handleNeatlineClickStep1(px, py)) return;
      const hitOpts = getVerifiedHitTestOptions(VERIFIED_HIT_SCREEN_PAD_PX);
      const hitBld = hitOpts.enabled
        ? buildingIndex.hitTestBuilding(px, py, hitOpts.padPx, { maxTier: hitOpts.maxTier })
        : null;
      if (hitBld) {
        selectDrawnBuilding(hitBld, { fly: false });
        return;
      }
      if (filterState.streetGrid) {
        const hitSt = buildingIndex.hitTestStreet(px, py, 5);
        if (hitSt) {
          selectStreet(hitSt, false);
          return;
        }
      }
      const [lng, lat] = getUnifiedTransform().imagePxToLngLat(px, py);
      const blkHit = buildingIndex.findBlockAtPx(px, py);
      inspectSpot({ lng, lat, px, py, block: blkHit?.block || null, fly: false });
    },
    onNeatlineHover: ({ px, py, screenX, screenY }) => {
      const hitOpts = getVerifiedHitTestOptions(VERIFIED_HIT_SCREEN_PAD_PX);
      const hitBld = hitOpts.enabled
        ? buildingIndex.hitTestBuilding(px, py, hitOpts.padPx, { maxTier: hitOpts.maxTier })
        : null;
      let hovBlk = null;
      if (hitBld) {
        ribbonCanvas?.setHoverState({ buildingId: hitBld.id });
        const tierLabel = getTierProvenanceMeta(hitBld.tier, eraYear, {
          sanbornMatched: isSanbornOccupancyMatched(hitBld),
        }).label;
        showMicroTooltip(hitBld.title, `${hitBld.addr} \u00b7 ${tierLabel}`, screenX, screenY);
      } else {
        const hitSt = filterState.streetGrid ? buildingIndex.hitTestStreet(px, py, 5) : null;
        if (hitSt) {
          ribbonCanvas?.setHoverState({ streetId: hitSt.id });
          const stTitle = formatStreetDisplayLabel(hitSt, { fallback: UNNAMED_STREET_FALLBACK });
          const { modern: nMod, isRenamed } = resolveStreetNames(hitSt);
          const sub =
            isRenamed
              ? `Modern ${nMod} \u00b7 Traced ${eraYear} Street`
              : `${(hitSt.district || "historic").replace(/_/g, " ")} \u00b7 Traced ${eraYear} Street`;
          showMicroTooltip(stTitle, sub, screenX, screenY);
        } else {
          const blkHit = buildingIndex.findBlockAtPx(px, py);
          hovBlk = blkHit?.block || null;
          ribbonCanvas?.setHoverState({
            blockId: hovBlk ? hovBlk.id : null,
            reticlePx: [px, py],
          });
          if (hovBlk) {
            const blkTitle =
              getBlockDisplayLabel(hovBlk, { includeWardFallback: true }) ||
              `${hovBlk.ward || "Historic"} Block`;
            const streetsSum = formatBlockStreetsSlash(hovBlk);
            const sub = streetsSum
              ? `${streetsSum} \u00b7 Click to inspect block`
              : `${hovBlk.ward || "Historic Houston"} \u00b7 Click to inspect block`;
            showMicroTooltip(blkTitle, sub, screenX, screenY);
          } else {
            showMicroTooltip(null, null, 0, 0);
          }
        }
      }

      if (stageLayout?.isSanbornActive() && lazySanborn.isMounted()) {
        lazySanborn.setHoverFromPanoramaPx(px, py);
      } else if (stageLayout?.isSkylineActive() && lazySkyline.isMounted()) {
        const [lng, lat] = getUnifiedTransform().imagePxToLngLat(px, py);
        const scr = lazySkyline.project([lng, lat]);
        const mapRect = mapContainerEl.getBoundingClientRect();
        if (scr.x >= 0 && scr.x <= mapRect.width && scr.y >= 0 && scr.y <= mapRect.height) {
          mapReticleEl.style.display = "block";
          mapReticleEl.style.left = `${scr.x}px`;
          mapReticleEl.style.top = `${scr.y}px`;
          mapReticleTagEl.textContent = hitBld
            ? hitBld.title
            : getBlockDisplayLabel(hovBlk, { includeWardFallback: true }) ||
              `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
        } else {
          mapReticleEl.style.display = "none";
        }
      }
    },
    onHoverLeave: () => {
      ribbonCanvas?.clearHoverOverlay();
      showMicroTooltip(null, null, 0, 0);
      if (mapReticleEl) mapReticleEl.style.display = "none";
      lazySanborn.clearHover();
    },
    onGcpDrag: (idx, newPx) => calibStudio?.handleDragOsdPx(idx, newPx),
  });

  curationController = createCurationController({
    drawerEl: document.getElementById("curate-drawer"),
    eraId: resolvedEraId,
    eraYear,
    neatline: eraManifest.panoramaNeatline,
    sandboxAdapter: sandbox,
    initialOverrides,
    getBuildingIndex: () => buildingIndex,
    getTransform: getUnifiedTransform,
    spatialIndex,
    getViewportTransform: () => osdController.getViewportTransform(),
    setCurateInteractionLock: (mode) => {
      osdController.setCurateInteractionLock(mode);
      lazySanborn.setCurateInteractionLock(mode);
    },
    onOverridesChanged: (nextOverrides) => {
      buildingIndex = buildingIndex.applyBuildingCurationOverrides(nextOverrides);
      sanbornIndex = createSanbornIndex({
        sanbornAtlas,
        streetLattice,
        buildingIndex,
        coordinateTransform: getUnifiedTransform(),
        artistBearingDeg,
        eraYear,
      });
      refreshCountBadge();
      searchIndex = makeSearchIndex();
      ribbonCanvas?.render();
    },
    onRequestCanvasRender: () => ribbonCanvas?.render(),
    onSelectBuilding: (bld, fly) => selectDrawnBuilding(bld, { fly }),
    onClearSelection: () => {
      applySelectionHighlights();
      inspector.close({ silent: true });
      cameraSync?.setActiveSelection(
        { bld: null, spot: null, special: null, blockId: null, corridor: null, vignette: null },
        { lngLat: null, immediateHash: true }
      );
      syncOverlayLayoutState();
    },
    onOpenStateChanged: (open) => {
      if (open) calibStudio?.setOpen?.(false);
      document.getElementById("btn-curate")?.classList.toggle("calib-active", open);
      syncOverlayLayoutState();
    },
  });

  ribbonCanvas = createRibbonCanvasController({
    canvasEl: document.getElementById("osd-ribbon-canvas"),
    paneEl: leftPaneEl,
    osdController,
    getBuildingIndex: () => buildingIndex,
    // Project natural waterways and railroads through the C-infinity global TPS rather than
    // piecewise block quads so bayous and rail lines never snap jaggedly at waterfront block edges.
    getTransform: () => calibrationSession.getTransform(),
    getCorridors: () => allCorridors,
    getFilterState: () => filterState,
    getCurateOverlayState: () => curationController.getOverlayState(),
    neatline: eraManifest.panoramaNeatline,
    vignettes: eraManifest.vignettes,
    geoBounds: eraManifest.geoBounds || null,
    corridorPxTraces: eraManifest.corridorPxTraces || null,
  });

  const initialViewMode =
    initialParsedHash?.view === "sanborn"
      ? "sanborn"
      : initialParsedHash?.view === "split"
        ? "split"
        : resolvedEraId;

  cameraSync = createCameraSyncController({
    eraId: resolvedEraId,
    osdPort: osdController.osdPort,
    skylinePort: null,
    sanbornPort: null,
    hashPort: {
      readHash: () => sandbox.readLocationHash(),
      writeHash: (h) => (writeHash ? writeHash(h) : sandbox.safeHistoryReplaceHash(h)),
    },
    getTransform: getUnifiedTransform,
    neatline: eraManifest.panoramaNeatline,
    baseMapZoom: eraManifest.artistCamera.zoom,
    baseOsdZoom: eraManifest.artistCamera.baseOsdZoom || DEFAULT_BASE_OSD_ZOOM,
    defaultBearing: eraManifest.artistCamera.bearing,
    defaultPitch: eraManifest.artistCamera.pitch,
    initialViewMode,
    initialSanbornYear: initialParsedHash?.syr ?? null,
    initialSanbornMatchAngle: Boolean(initialParsedHash?.srot),
    sanbornEditionYears: sanbornIndex.getEditionYears(),
  });

  stageLayout = createSplitStageController({
    eraId: resolvedEraId,
    eraYear,
    splitStageEl,
    panesStageEl: document.getElementById("panes-stage"),
    leftPaneEl,
    dividerEl: document.getElementById("split-divider"),
    sanbornWrapEl,
    skylineWrapEl,
    sanbornOnlyControlsEl: document.getElementById("sanborn-only-controls"),
    splitOnlyControlsEl: document.getElementById("split-only-controls"),
    eraModePillEl: document.getElementById("era-mode-pill"),
    btnCompareSanborn,
    btnCompare2026,
    onClearReticles: clearAllReticles,
    lazySanborn,
    lazySkyline,
    osdController,
    getCameraSync: () => cameraSync,
    getRibbonCanvas: () => ribbonCanvas,
  });

  function rebuildAllGcpMarkers() {
    const gcps = calibrationSession.getGcps();
    osdController.setGcpOverlays(gcps);
    lazySkyline.setGcpMarkers(gcps, (idx, newLngLat) => {
      calibStudio?.handleDragMapLngLat(idx, newLngLat);
    });
  }

  function refreshAllCorridors() {
    lazySkyline.setCorridors(filteredSkylineCorridors(), filterState.streetGrid);
    ribbonCanvas.render();
  }

  calibStudio = createCalibrationStudio({
    eraYear,
    calibrationSession,
    initialGcps: eraManifest.gcps,
    sandboxAdapter: sandbox,
    filterState,
    onTransformUpdated: () => ribbonCanvas.render(),
    onFiltersChanged: () => refreshAllCorridors(),
    onRebuildGcpMarkers: () => rebuildAllGcpMarkers(),
    onOpenStateChanged: (open) => {
      if (open) curationController?.close?.();
      cameraSync.setActiveSelection({ calib: open });
      syncOverlayLayoutState();
    },
    onEnsureSplitView: () => {
      if (!stageLayout.isSkylineActive()) {
        stageLayout.setRightPaneMode("skyline", { syncToCurrentOsd: true });
      }
    },
  });

  for (const h of eraManifest.hotspots) {
    const dot = createHotspotPinElement(h, (spot) =>
      selectHotspot(spot, true, { preserveZoom: true })
    );
    lazySkyline.addHotspotMarker(dot, h.lngLat);
  }

  function commitSelection({
    highlights = {},
    selection = {},
    flyOpts = null,
    fly = false,
    syncHash = true,
  } = {}) {
    applySelectionHighlights(highlights);
    const fullSel = {
      bld: null,
      spot: null,
      special: flyOpts?.specialId ?? null,
      blockId: flyOpts?.blockId ?? null,
      corridor: null,
      vignette: null,
      ...selection,
    };
    if (fly && flyOpts) {
      cameraSync.flyToTarget({
        ...flyOpts,
        bldId: fullSel.bld,
        spotId: fullSel.spot,
        specialId: fullSel.special,
        blockId: fullSel.blockId,
        corridorId: fullSel.corridor,
        vignetteId: fullSel.vignette,
      });
    } else if (syncHash) {
      cameraSync.setActiveSelection(fullSel, {
        px: flyOpts?.px,
        py: flyOpts?.py,
        lngLat: flyOpts?.lngLat ?? null,
        immediateHash: true,
      });
      syncOverlayLayoutState();
    }
  }

  function buildSelectionFlightPlan({
    px,
    py,
    lngLat,
    fly = false,
    preserveZoom = true,
    targetOsdZoom = null,
    minOsdZoom = 6.2,
    minMapZoom = 16.8,
    applyArtistOrientation = false,
    syncHash = true,
    skipSanbornFocus = false,
    specialId = null,
    blockId = null,
    isSpotSelection = false,
  }) {
    const panOutOfOverlay =
      !fly &&
      syncHash &&
      !osdController.isMasterPxVisibleUnobstructed(px, py, UNOBSTRUCTED_MARGIN_PX);
    const splitCenterOnly =
      !fly &&
      !panOutOfOverlay &&
      syncHash &&
      ((stageLayout.isSkylineActive() && lazySkyline.isMounted()) ||
        (stageLayout.isSanbornActive() && lazySanborn.isMounted() && !skipSanbornFocus));
    const keepFraming = !fly || preserveZoom || panOutOfOverlay;

    if (splitCenterOnly) {
      return {
        shouldFly: true,
        flyOpts: {
          px,
          py,
          lngLat,
          specialId,
          blockId,
          isSpotSelection,
          durationMs: 450,
          skipOsdPan: true,
          skipSanbornFocus,
        },
      };
    }

    let osdZoom = null;
    if (!panOutOfOverlay) {
      if (Number.isFinite(targetOsdZoom)) {
        osdZoom = targetOsdZoom;
      } else if (!keepFraming) {
        osdZoom = Math.max(osdController.osdPort.getZoom(), minOsdZoom);
      }
    }

    const orient3d = applyArtistOrientation && !keepFraming && is3dArtistAngle;
    return {
      shouldFly: fly || panOutOfOverlay,
      flyOpts: {
        px,
        py,
        lngLat,
        specialId,
        blockId,
        isSpotSelection,
        osdZoom,
        mapZoom: keepFraming ? null : Math.max(lazySkyline.getZoom(), minMapZoom),
        bearing: orient3d ? eraManifest.artistCamera.bearing : undefined,
        pitch: orient3d ? eraManifest.artistCamera.pitch : undefined,
        durationMs: keepFraming ? 460 : 700,
        skipSanbornFocus,
      },
    };
  }

  /**
   * Resolve final flight framing strictly AFTER `inspector.show*()` has docked/resized
   * split panes synchronously via `onLayoutStateChanged`, so a deferred framing resolver
   * measures post-dock `#left-pane` bounds and zoom.
   */
  function resolveFraming(framing, defaults) {
    const resolved = typeof framing === "function" ? framing() : framing;
    return { ...defaults, ...(resolved || {}) };
  }

  function selectDrawnBuilding(
    bld,
    {
      fly = false,
      preserveZoom = true,
      framing = null,
      syncHash = true,
      skipSanbornFocus = false,
    } = {}
  ) {
    inspector.showDrawnBuilding(bld);
    if (curationController.isOpen()) {
      curationController.populateFormFromBuilding(bld);
    }

    const resolvedFraming = resolveFraming(framing, {
      fly,
      preserveZoom,
      targetOsdZoom: null,
    });

    const plan = buildSelectionFlightPlan({
      px: bld.px[0],
      py: bld.px[1],
      lngLat: bld.lngLat,
      fly: resolvedFraming.fly,
      preserveZoom: resolvedFraming.preserveZoom,
      targetOsdZoom: resolvedFraming.targetOsdZoom,
      minOsdZoom: 6.2,
      minMapZoom: 16.8,
      applyArtistOrientation: true,
      syncHash,
      skipSanbornFocus,
    });

    commitSelection({
      highlights: { chipId: bld.spotId || bld.id, buildingId: bld.id },
      selection: { bld: bld.id, spot: resolvedFraming.fly ? bld.spotId || null : null },
      fly: plan.shouldFly,
      syncHash,
      flyOpts: plan.flyOpts,
    });
  }

  function selectHotspot(h, fly = true, { preserveZoom = false, syncHash = true } = {}) {
    const linkedBld = buildingIndex.getBuildingBySpotId(h.id);
    if (linkedBld) {
      selectDrawnBuilding(linkedBld, { fly, preserveZoom, syncHash });
      return;
    }
    inspector.showHotspot(h, null);
    const plan = buildSelectionFlightPlan({
      px: h.px[0],
      py: h.px[1],
      lngLat: h.lngLat,
      fly,
      preserveZoom,
      minOsdZoom: 5.8,
      minMapZoom: 16.6,
      syncHash,
    });
    commitSelection({
      highlights: { chipId: h.id },
      selection: { spot: h.id },
      fly: plan.shouldFly,
      syncHash,
      flyOpts: plan.flyOpts,
    });
  }

  function resolveVignetteTarget(vig) {
    const linkedSpot = resolveHotspotByIdOrSlug(eraManifest.hotspots, vig.targetSpotId);
    const linkedBld = linkedSpot ? buildingIndex.getBuildingBySpotId(linkedSpot.id) : null;
    const targetLngLat = linkedBld
      ? linkedBld.lngLat
      : linkedSpot
        ? linkedSpot.lngLat
        : vig.lngLat;
    const targetPx = linkedBld
      ? linkedBld.px
      : linkedSpot
        ? linkedSpot.px
        : getUnifiedTransform().lngLatToImagePx(targetLngLat[0], targetLngLat[1]);
    return { linkedSpot, linkedBld, targetLngLat, targetPx };
  }

  function resolveCorridorTarget(corr) {
    const lines = corr.multiCoords || (corr.coords ? [corr.coords] : []);
    const midLine = lines[0] || [eraManifest.artistCamera.center];
    const midLngLat = midLine[Math.floor(midLine.length / 2)];
    const midPx = getUnifiedTransform().lngLatToImagePx(midLngLat[0], midLngLat[1]);
    return { midLngLat, midPx };
  }

  function selectVignette(vig, fly = true, { fromBorder = false, syncHash = true } = {}) {
    const { linkedSpot, linkedBld, targetLngLat, targetPx } = resolveVignetteTarget(vig);
    inspector.showVignette(vig, linkedSpot, linkedBld);
    commitSelection({
      highlights: {
        chipId: linkedSpot ? linkedSpot.id : vig.id,
        buildingId: linkedBld ? linkedBld.id : null,
      },
      selection: { bld: linkedBld ? linkedBld.id : null, vignette: vig.id },
      fly,
      syncHash,
      flyOpts: {
        px: targetPx[0],
        py: targetPx[1],
        lngLat: targetLngLat,
        osdZoom: fromBorder ? null : Math.max(osdController.osdPort.getZoom(), 5.8),
        mapZoom: Math.max(lazySkyline.getZoom(), 16.65),
        durationMs: 650,
        skipOsdPan: fromBorder,
      },
    });
  }

  function selectStreet(st, fly = true) {
    const midPx = getPolylineMidpointPx(st?.pxPolyline);
    if (!midPx) return;
    if (!filterState.streetGrid) setStreetGridVisible(true);
    const midLngLat = getUnifiedTransform().imagePxToLngLat(midPx[0], midPx[1]);
    inspector.showStreet(st, midLngLat, midPx);
    commitSelection({
      highlights: { streetId: st.id },
      fly,
      flyOpts: {
        px: midPx[0],
        py: midPx[1],
        lngLat: midLngLat,
        osdZoom: Math.max(osdController.osdPort.getZoom(), 4.6),
        mapZoom: Math.max(lazySkyline.getZoom(), 16.0),
        durationMs: 650,
      },
    });
  }

  function selectCorridor(corr, fly = true, { syncHash = true } = {}) {
    if (!filterState.streetGrid) setStreetGridVisible(true);
    const { midLngLat, midPx } = resolveCorridorTarget(corr);
    inspector.showCorridor(corr, midLngLat, midPx);
    commitSelection({
      highlights: { chipId: corr.id, corridorId: corr.id },
      selection: { corridor: corr.id },
      fly,
      syncHash,
      flyOpts: {
        px: midPx[0],
        py: midPx[1],
        lngLat: midLngLat,
        osdZoom: Math.max(osdController.osdPort.getZoom(), 4.1),
        mapZoom: Math.max(lazySkyline.getZoom(), 15.85),
        durationMs: 700,
      },
    });
  }

  function inspectSpot({
    lng,
    lat,
    px,
    py,
    block = null,
    fly = false,
    preserveZoom = null,
    framing = null,
    skipSanbornFocus = false,
    preserveSanbornSelection = false,
    churchOverride = null,
    lostOverride = null,
    buildingOverride = null,
    sanbornSpecialOverride = null,
  }) {
    const verifiedPlacesOnBlock = block ? buildingIndex.getBuildingsInBlock(block.id) : [];
    inspector.showArbitrarySpot({
      lng,
      lat,
      px,
      py,
      block,
      verifiedPlacesOnBlock,
      churchOverride,
      lostOverride,
      buildingOverride,
      sanbornSpecialOverride,
    });
    const zoomTarget = Boolean(
      churchOverride || lostOverride || buildingOverride || sanbornSpecialOverride
    );
    const resolvedFraming = resolveFraming(framing, {
      fly,
      preserveZoom: typeof preserveZoom === "boolean" ? preserveZoom : !zoomTarget,
      targetOsdZoom: null,
    });
    const plan = buildSelectionFlightPlan({
      px,
      py,
      lngLat: [lng, lat],
      fly: resolvedFraming.fly,
      preserveZoom: resolvedFraming.preserveZoom,
      targetOsdZoom: resolvedFraming.targetOsdZoom,
      minOsdZoom: 5.2,
      minMapZoom: 16.5,
      skipSanbornFocus,
      specialId: sanbornSpecialOverride?.id || null,
      blockId: block?.id || null,
      isSpotSelection: true,
    });
    commitSelection({
      highlights: {
        preserveSanbornSelection,
        selectedSpot: {
          blockId: block?.id || null,
          px: [px, py],
        },
      },
      selection: {
        special: sanbornSpecialOverride?.id || null,
        blockId: block?.id || null,
      },
      fly: plan.shouldFly,
      flyOpts: plan.flyOpts,
    });
  }

  jumpStrip = mountExploreJumpStrip({
    jumpStripEl: document.getElementById("jump-strip"),
    eraManifest,
    allCorridors,
    onSelectFeaturedHotspot: (h) => selectHotspot(h, true, { preserveZoom: false }),
    onOpenVignetteGallery: () => {
      osdController.showVignetteGallery();
      const defaultVigIdx = Number.isInteger(eraManifest.defaultVignetteIndex)
        ? eraManifest.defaultVignetteIndex
        : eraManifest.vignettes?.length > 6 && Array.isArray(eraManifest.vignetteBandY)
          ? 6
          : 0;
      const firstVig = eraManifest.vignettes?.[defaultVigIdx] || eraManifest.vignettes?.[0];
      if (firstVig) selectVignette(firstVig, false, { fromBorder: true });
    },
    onSelectCorridor: (corr) => selectCorridor(corr, true),
  });

  const isUiChromeEvent = (e) => Boolean(e?.target?.closest?.(PANE_UI_CHROME_SELECTOR));

  leftPaneEl.addEventListener(
    "pointerdown",
    (e) => {
      if (isUiChromeEvent(e)) return;
      cameraSync.onPointerDown("osd");
    },
    { signal: winSignal }
  );
  leftPaneEl.addEventListener(
    "wheel",
    (e) => {
      if (isUiChromeEvent(e)) return;
      cameraSync.onWheel("osd");
    },
    { passive: true, signal: winSignal }
  );
  rightPaneEl.addEventListener(
    "pointerdown",
    (e) => {
      if (isUiChromeEvent(e)) return;
      const mode = stageLayout.getRightPaneMode();
      if (mode === "sanborn") cameraSync.onPointerDown("sanborn");
      else if (mode === "skyline") cameraSync.onPointerDown("map");
    },
    { signal: winSignal }
  );
  rightPaneEl.addEventListener(
    "wheel",
    (e) => {
      if (isUiChromeEvent(e)) return;
      const mode = stageLayout.getRightPaneMode();
      if (mode === "sanborn") cameraSync.onWheel("sanborn");
      else if (mode === "skyline") cameraSync.onWheel("map");
    },
    { passive: true, signal: winSignal }
  );

  for (const releaseEvent of ["pointerup", "pointercancel", "lostpointercapture", "blur"]) {
    window.addEventListener(releaseEvent, () => cameraSync.releasePointer(), {
      signal: winSignal,
    });
  }

  const btnArtist = document.getElementById("btn-artist-angle");
  const btnTopDown = document.getElementById("btn-top-down");

  lazySkyline.on("move", () => {
    if (!stageLayout.isSkylineActive()) return;
    const b = Math.round(lazySkyline.getBearing());
    const p = Math.round(lazySkyline.getPitch());
    is3dArtistAngle = p > 5;
    btnArtist?.classList.toggle("active", is3dArtistAngle);
    btnTopDown?.classList.toggle("active", !is3dArtistAngle);
    const normB = ((b % 360) + 360) % 360;
    document.getElementById("camera-readout").textContent =
      `Camera: ${normB}\u00b0 Bearing, ${p}\u00b0 Pitch`;
    cameraSync.onSkylineMove();
  });

  lazySkyline.on("moveend", () => {
    if (stageLayout.isSkylineActive()) cameraSync.notifyMapMoveEnd();
  });

  lazySkyline.on("mousemove", (e) => {
    if (!stageLayout.isSkylineActive() || !osdController.osdPort.isReady()) return;
    const { lng, lat } = e.lngLat;
    const [px, py] = getUnifiedTransform().lngLatToImagePx(lng, lat);
    const hitBld = buildingIndex.hitTestBuilding(px, py, 6);
    updateOsdReticleAtPx(px, py, hitBld ? hitBld.title : `${eraYear} Block`);
  });

  lazySkyline.onCanvasMouseLeave(() => {
    clearOsdReticle();
  });

  lazySkyline.on("click", (e) => {
    if (!stageLayout.isSkylineActive()) return;
    const { lng, lat } = e.lngLat;
    if (calibStudio.handleMapClickStep2(lng, lat)) return;
    clearOsdReticle();
    const [px, py] = getUnifiedTransform().lngLatToImagePx(lng, lat);
    const hitBld = buildingIndex.hitTestBuilding(px, py, 6);
    if (hitBld) {
      selectDrawnBuilding(hitBld, { fly: true, preserveZoom: true });
      return;
    }
    const blkHit = buildingIndex.findBlockAtPx(px, py);
    inspectSpot({ lng, lat, px, py, block: blkHit?.block || null, fly: true });
  });

  searchController = mountSearchController({
    inputEl: searchInputEl,
    dropdownEl: searchDropdownEl,
    getCatalog: () => ({ searchIndex }),
    onSelectResult: (item) => {
      if (item.kind === "drawn_building") {
        selectDrawnBuilding(item.payload, { fly: true, preserveZoom: false });
      } else if (item.kind === "sanborn_special") {
        const sp = item.payload;
        const linked = buildingIndex.resolveBuildingTarget({
          spotId: sp.spotId,
          specialId: sp.id,
        });
        if (linked) {
          selectDrawnBuilding(linked, { fly: true, preserveZoom: false });
        } else {
          const [px, py] = getUnifiedTransform().lngLatToImagePx(sp.lngLat[0], sp.lngLat[1]);
          const blkHit = buildingIndex.findBlockAtPx(px, py);
          inspectSpot({
            lng: sp.lngLat[0],
            lat: sp.lngLat[1],
            px,
            py,
            block: blkHit?.block || null,
            fly: true,
            sanbornSpecialOverride: sp,
          });
        }
      } else if (item.kind === "hotspot") {
        selectHotspot(item.payload, true);
      } else if (item.kind === "vignette") {
        selectVignette(item.payload, true);
      } else if (item.kind === "block") {
        const blk = buildingIndex.getBlockById(item.id) || item.payload;
        const pxCenter = getBlockCenterPx(blk);
        if (blk && pxCenter) {
          const cx = Math.round(pxCenter[0]);
          const cy = Math.round(pxCenter[1]);
          const unified = getUnifiedTransform();
          const [lng, lat] =
            unified && typeof unified.imagePxToLngLat === "function"
              ? unified.imagePxToLngLat(cx, cy)
              : getQuadCenter(blk.quadLngLat) || [-95.36108, 29.76108];
          inspectSpot({
            lng,
            lat,
            px: cx,
            py: cy,
            block: blk,
            fly: true,
            targetOsdZoom: Math.max(osdController.osdPort.getZoom(), 5.0),
          });
        }
      } else if (item.kind === "street") {
        selectStreet(item.payload, true);
      } else if (item.kind === "corridor") {
        selectCorridor(item.payload, true);
      } else if (item.kind === "church") {
        const ch = item.payload;
        const [px, py] = getUnifiedTransform().lngLatToImagePx(ch.lngLat[0], ch.lngLat[1]);
        inspectSpot({ lng: ch.lngLat[0], lat: ch.lngLat[1], px, py, fly: true, churchOverride: ch });
      } else if (item.kind === "lost" || item.kind === "building") {
        const p = item.payload;
        const [px, py] = getUnifiedTransform().lngLatToImagePx(p.lng, p.lat);
        const hitBld = buildingIndex.hitTestBuilding(px, py, 16);
        const isSameEntity =
          hitBld &&
          ((item.kind === "lost" && hitBld.lostId && hitBld.lostId === p.id) ||
            (item.kind === "building" && hitBld.hcad && hitBld.hcad === p.hcad_num));
        if (isSameEntity) {
          selectDrawnBuilding(hitBld, { fly: true, preserveZoom: false });
        } else {
          const blkHit = buildingIndex.findBlockAtPx(px, py);
          inspectSpot({
            lng: p.lng,
            lat: p.lat,
            px,
            py,
            block: blkHit?.block || null,
            fly: true,
            lostOverride: item.kind === "lost" ? p : null,
            buildingOverride: item.kind === "building" ? p : null,
          });
        }
      }
    },
  });

  if (searchInputEl && !buildingsFcHydrated && typeof bridgeData.loadBuildingsFc === "function") {
    const triggerSearchHydration = () => {
      ensureBuildingsFcLoaded({ showStatus: false }).catch(() => {});
    };
    searchInputEl.addEventListener("focus", triggerSearchHydration, { once: true, signal: winSignal });
    searchInputEl.addEventListener("input", triggerSearchHydration, { once: true, signal: winSignal });
  }

  const btnVerifiedPlaces = document.getElementById("btn-verified-places");
  btnVerifiedPlaces?.addEventListener(
    "click",
    () => {
      filterState.verifiedPlaces = !filterState.verifiedPlaces;
      btnVerifiedPlaces.classList.toggle("gold-active", filterState.verifiedPlaces);
      ribbonCanvas.render();
    },
    { signal: winSignal }
  );

  const btnStreetGrid = document.getElementById("btn-street-grid");
  function setStreetGridVisible(visible) {
    filterState.streetGrid = Boolean(visible);
    btnStreetGrid?.classList.toggle("ribbon-active", filterState.streetGrid);
    refreshAllCorridors();
  }
  btnStreetGrid?.addEventListener("click", () => setStreetGridVisible(!filterState.streetGrid), {
    signal: winSignal,
  });

  const btnBlockNumbers = document.getElementById("btn-block-numbers");
  btnBlockNumbers?.addEventListener(
    "click",
    () => {
      filterState.blockNumbers = !filterState.blockNumbers;
      btnBlockNumbers.classList.toggle("gold-active", filterState.blockNumbers);
      ribbonCanvas.render();
    },
    { signal: winSignal }
  );

  const btnPins = document.getElementById("btn-toggle-pins");
  btnPins?.addEventListener(
    "click",
    () => {
      pinsVisible = !pinsVisible;
      btnPins.classList.toggle("active", pinsVisible);
      osdController.setPinsVisible(pinsVisible);
      lazySkyline.setPinsVisible(pinsVisible);
    },
    { signal: winSignal }
  );

  document.getElementById("btn-curate")?.addEventListener(
    "click",
    () => {
      const activeBldId = cameraSync.getActiveSelection().bld;
      const activeBld = activeBldId ? buildingIndex.getBuildingById(activeBldId) : null;
      curationController.toggle(activeBld);
    },
    { signal: winSignal }
  );

  function resolveActiveSplitTarget(mode, explicitTarget = null) {
    const hasExplicit = Boolean(explicitTarget);
    if (!hasExplicit && cameraSync.isSelectionPannedAway?.()) return null;
    const selTarget = cameraSync.getActiveSelectionTarget();
    const effBldId = hasExplicit ? explicitTarget.bldId ?? null : selTarget.bld ?? null;
    const effSpotId = hasExplicit ? explicitTarget.spotId ?? null : selTarget.spot ?? null;
    const effSpecialId = hasExplicit ? explicitTarget.specialId ?? null : selTarget.special ?? null;
    const effBlockId = hasExplicit ? explicitTarget.blockId ?? null : selTarget.blockId ?? null;
    const activeBld = buildingIndex.resolveBuildingTarget({
      bldId: effBldId,
      spotId: effSpotId,
      specialId: effSpecialId,
    });
    const activeSpot =
      !activeBld && effSpotId ? resolveHotspotByIdOrSlug(eraManifest.hotspots, effSpotId) : null;
    const effVigId = hasExplicit ? explicitTarget.vignetteId ?? null : selTarget.vignette ?? null;
    const activeVig = effVigId
      ? (eraManifest.vignettes || []).find((v) => v.id === effVigId) || null
      : null;
    const vigTarget = activeVig ? resolveVignetteTarget(activeVig) : null;
    const effCorrId = hasExplicit ? explicitTarget.corridorId ?? null : selTarget.corridor ?? null;
    const activeCorr =
      !activeBld && !activeSpot && !vigTarget && effCorrId
        ? allCorridors.find((c) => c.id === effCorrId) || null
        : null;
    const corrTarget = activeCorr ? resolveCorridorTarget(activeCorr) : null;

    const explicitPx =
      hasExplicit && Number.isFinite(explicitTarget.px) && Number.isFinite(explicitTarget.py)
        ? [explicitTarget.px, explicitTarget.py]
        : null;
    let entityPx = hasExplicit ? null : selTarget.px;
    let entityLngLat = hasExplicit ? null : selTarget.lngLat;
    if (activeBld) {
      entityPx = activeBld.px;
      entityLngLat = activeBld.lngLat;
    } else if (activeSpot) {
      entityPx = activeSpot.px;
      entityLngLat = activeSpot.lngLat;
    } else if (vigTarget) {
      entityPx = vigTarget.targetPx;
      entityLngLat = vigTarget.targetLngLat;
    } else if (corrTarget) {
      entityPx = corrTarget.midPx;
      entityLngLat = corrTarget.midLngLat;
    }
    const pxPair = explicitPx || entityPx;
    const llPair =
      explicitTarget?.lngLat ||
      (explicitPx
        ? getUnifiedTransform().imagePxToLngLat(explicitPx[0], explicitPx[1])
        : entityLngLat);

    const hasSanbornIdentity = Boolean(effBldId || effSpotId || effSpecialId || effBlockId || pxPair);
    if ((mode === "sanborn" && !hasSanbornIdentity) || (mode === "skyline" && (!pxPair || !llPair))) {
      return null;
    }
    const effBldOut = activeBld ? activeBld.id : effBldId;
    const effSpotOut = activeSpot ? activeSpot.id : activeBld?.spotId || effSpotId;
    const isSpotSelection = hasExplicit
      ? Boolean(explicitTarget.isSpotSelection)
      : Boolean(
          !effBldOut &&
            !effSpotOut &&
            !effSpecialId &&
            !effCorrId &&
            !effVigId &&
            (effBlockId || pxPair)
        );
    return {
      px: pxPair ? pxPair[0] : null,
      py: pxPair ? pxPair[1] : null,
      lngLat: llPair || null,
      bldId: effBldOut,
      spotId: effSpotOut,
      specialId: effSpecialId,
      blockId: effBlockId || activeBld?.blockId || null,
      isSpotSelection,
      corridorId: effCorrId,
      vignetteId: effVigId,
    };
  }

  function activateSplitComparison(
    targetMode,
    { explicitTarget = null, preferredYear = undefined, toggleOffIfActive = false } = {}
  ) {
    const isActive =
      targetMode === "sanborn" ? stageLayout.isSanbornActive() : stageLayout.isSkylineActive();
    const nextMode = toggleOffIfActive && isActive ? "none" : targetMode;
    const splitTarget =
      nextMode === targetMode ? resolveActiveSplitTarget(targetMode, explicitTarget) : null;
    if (targetMode === "sanborn" && preferredYear !== undefined) {
      lazySanborn.setPreferredYear(preferredYear, { reload: false });
    }
    stageLayout.setRightPaneMode(nextMode, {
      syncToCurrentOsd: !splitTarget,
      updateHash: !splitTarget,
      ...(preferredYear !== undefined ? { preferredYear } : {}),
    });
    jumpStrip?.updateScrollCues?.();
    if (splitTarget) {
      const skipOsdPan =
        Boolean(splitTarget.vignetteId) ||
        !Number.isFinite(splitTarget.px) ||
        osdController.isMasterPxVisibleUnobstructed(
          splitTarget.px,
          splitTarget.py,
          UNOBSTRUCTED_MARGIN_PX
        );
      cameraSync.flyToTarget({
        ...splitTarget,
        skipOsdPan,
        osdZoom: null,
        mapZoom: targetMode === "skyline" ? Math.max(lazySkyline.getZoom(), 16.6) : null,
        durationMs: 420,
      });
    }
  }

  btnCompareSanborn?.addEventListener(
    "click",
    () => activateSplitComparison("sanborn", { toggleOffIfActive: true }),
    { signal: winSignal }
  );
  btnCompare2026?.addEventListener(
    "click",
    () => activateSplitComparison("skyline", { toggleOffIfActive: true }),
    { signal: winSignal }
  );

  sanbornYearSelectEl?.addEventListener(
    "change",
    () => {
      const yr = normalizeSanbornYear(sanbornYearSelectEl.value, sanbornIndex.getEditionYears());
      const prefVal = formatSanbornYearSelectValue(yr);
      if (sanbornYearSelectEl.value !== prefVal) {
        sanbornYearSelectEl.value = prefVal;
      }
      inspector.setPreferredSanbornYear(yr);
      cameraSync.setSanbornPrefs({ year: yr }, { updateHash: true });
    },
    { signal: winSignal }
  );

  btnSanbornRotate?.addEventListener(
    "click",
    () => {
      const nextMatched = !lazySanborn.isMatchedAngle();
      cameraSync.setSanbornPrefs({ matchAngle: nextMatched }, { updateHash: true });
      if (!lazySanborn.isMounted()) {
        const prefYr = lazySanborn.getPreferredYear();
        syncSanbornHeaderControls({
          sheet: null,
          year: prefYr || sanbornIndex.getDefaultYear(),
          preferredYear: prefYr,
          isMatchedAngle: nextMatched,
        });
      }
    },
    { signal: winSignal }
  );

  const btnSync = document.getElementById("btn-sync-lock");
  const btnSanbornSync = document.getElementById("btn-sanborn-sync-lock");
  function toggleCameraSyncLock() {
    const next = !cameraSync.isSyncEnabled();
    cameraSync.setSyncEnabled(next);
    for (const b of [btnSync, btnSanbornSync]) {
      if (b) {
        b.classList.toggle("active", next);
        b.textContent = next ? "Sync: On" : "Sync: Off";
      }
    }
  }
  btnSync?.addEventListener("click", toggleCameraSyncLock, { signal: winSignal });
  btnSanbornSync?.addEventListener("click", toggleCameraSyncLock, { signal: winSignal });

  let survivorsHighlighted = true;
  const btnSurv = document.getElementById("btn-survivors");
  btnSurv?.addEventListener(
    "click",
    () => {
      survivorsHighlighted = !survivorsHighlighted;
      btnSurv.classList.toggle("gold-active", survivorsHighlighted);
      lazySkyline.setSurvivorsHighlighted(survivorsHighlighted);
    },
    { signal: winSignal }
  );

  let showGhosts = true;
  const btnGhosts = document.getElementById("btn-ghosts");
  btnGhosts?.addEventListener(
    "click",
    () => {
      showGhosts = !showGhosts;
      btnGhosts.classList.toggle("active", showGhosts);
      lazySkyline.setGhostsVisible(showGhosts);
    },
    { signal: winSignal }
  );

  document.getElementById("btn-reset-osd")?.addEventListener(
    "click",
    () => {
      osdController.showFullDrawing();
    },
    { signal: winSignal }
  );

  document.getElementById("btn-vignettes-osd")?.addEventListener(
    "click",
    () => {
      osdController.showVignetteGallery();
    },
    { signal: winSignal }
  );

  btnArtist?.addEventListener(
    "click",
    () => {
      is3dArtistAngle = true;
      btnArtist.classList.add("active");
      btnTopDown?.classList.remove("active");
      lazySkyline.easeTo({
        bearing: eraManifest.artistCamera.bearing,
        pitch: eraManifest.artistCamera.pitch,
        duration: 800,
      });
    },
    { signal: winSignal }
  );

  btnTopDown?.addEventListener(
    "click",
    () => {
      is3dArtistAngle = false;
      btnTopDown.classList.add("active");
      btnArtist?.classList.remove("active");
      lazySkyline.easeTo({ bearing: 0, pitch: 0, duration: 800 });
    },
    { signal: winSignal }
  );

  let showSatellite = false;
  const btnSat = document.getElementById("btn-satellite");
  btnSat?.addEventListener(
    "click",
    () => {
      showSatellite = !showSatellite;
      btnSat.classList.toggle("active", showSatellite);
      lazySkyline.setSatelliteVisible(showSatellite);
    },
    { signal: winSignal }
  );

  // Populate `#sanborn-year-select` and synchronize all era-specific DOM chrome BEFORE
  // `applyParsedDeepLink` assigns `sanbornYearSelectEl.value` or activates split panes.
  populateSanbornYearSelect(sanbornYearSelectEl, sanbornIndex.getEditionYears());
  syncEraChromeAndControls({
    doc: document,
    eraId: resolvedEraId,
    eraManifest,
    sanbornIndex,
    filterState,
    pinsVisible,
    is3dArtistAngle,
    showSatellite,
    survivorsHighlighted,
    showGhosts,
    syncLocked: true,
    matchAngle: Boolean(initialParsedHash?.srot),
  });
  stageLayout.setRightPaneMode("none", { syncToCurrentOsd: false, updateHash: false });

  function applyParsedDeepLink(parsedHash) {
    if (!parsedHash) return false;
    const desiredPaneMode =
      parsedHash.view === "sanborn"
        ? "sanborn"
        : parsedHash.view === "split"
          ? "skyline"
          : "none";

    const explicitSyr = normalizeSanbornYear(parsedHash.syr, sanbornIndex.getEditionYears());
    inspector.setPreferredSanbornYear(explicitSyr);

    const modeChanged = stageLayout.getRightPaneMode() !== desiredPaneMode;
    if (modeChanged) {
      stageLayout.setRightPaneMode(desiredPaneMode, {
        syncToCurrentOsd: false,
        updateHash: false,
        preferredYear: explicitSyr,
        matchAngle: Boolean(parsedHash.srot),
      });
    } else if (desiredPaneMode === "sanborn") {
      lazySanborn.setPreferredYear(explicitSyr, { reload: false });
      lazySanborn.setMatchedAngle(Boolean(parsedHash.srot));
    }
    if (desiredPaneMode === "sanborn") {
      syncSanbornHeaderControls({
        sheet: lazySanborn.getCurrentSheet(),
        year: lazySanborn.getCurrentSheet()?.year || explicitSyr || sanbornIndex.getDefaultYear(),
        preferredYear: explicitSyr,
        isMatchedAngle: Boolean(parsedHash.srot),
      });
    }

    calibStudio.setOpen(Boolean(parsedHash.calib), { silent: true });

    let matchedEntity = false;
    const didHydrateCamera = cameraSync.hydrateFromDeepLink(parsedHash, {
      resolveBuilding: (bldId) => {
        const foundBld = buildingIndex.resolveBuildingTarget({
          bldId,
          spotId: bldId,
          specialId: bldId,
        });
        if (foundBld) {
          matchedEntity = true;
          selectDrawnBuilding(foundBld, { fly: false, syncHash: false, skipSanbornFocus: true });
          return foundBld;
        }
        return null;
      },
      resolveSpot: (spotId) => {
        const foundSpot = resolveHotspotByIdOrSlug(eraManifest.hotspots, spotId);
        if (!foundSpot) return null;
        matchedEntity = true;
        const linkedBld = buildingIndex.getBuildingBySpotId(foundSpot.id);
        if (linkedBld) {
          selectDrawnBuilding(linkedBld, { fly: false, syncHash: false, skipSanbornFocus: true });
          return {
            ...foundSpot,
            px: linkedBld.px,
            lngLat: linkedBld.lngLat,
            linkedBldId: linkedBld.id,
          };
        }
        selectHotspot(foundSpot, false, { syncHash: false });
        return foundSpot;
      },
      resolveVignette: (vigId) => {
        const found = eraManifest.vignettes.find((v) => v.id === vigId);
        if (!found) return null;
        matchedEntity = true;
        selectVignette(found, false, { syncHash: false });
        const {
          linkedBld,
          targetLngLat: resolvedLngLat,
          targetPx: resolvedPx,
        } = resolveVignetteTarget(found);
        return {
          ...found,
          linkedBldId: linkedBld ? linkedBld.id : null,
          resolvedLngLat,
          resolvedPx,
        };
      },
      resolveCorridor: (corrId) => {
        const found = allCorridors.find((c) => c.id === corrId);
        if (!found) return null;
        matchedEntity = true;
        selectCorridor(found, false, { syncHash: false });
        const { midLngLat, midPx } = resolveCorridorTarget(found);
        return { ...found, midLngLat, midPx };
      },
    });

    if (!matchedEntity) {
      applySelectionHighlights();
      inspector.close({ silent: true });
    }

    return didHydrateCamera;
  }

  if (initialParsedHash) {
    const didHydrateCamera = applyParsedDeepLink(initialParsedHash);
    osdController.markDeepLinkApplied(didHydrateCamera);
  }

  osdController.whenReady(() => {
    rebuildAllGcpMarkers();
    cameraSync.flushPendingDeepLinkToOsd();
    ribbonCanvas.render();
  });

  function applyHashChange(nextParsed) {
    const didHydrateCamera = applyParsedDeepLink(nextParsed);
    if (didHydrateCamera) {
      osdController.markDeepLinkApplied(true);
    }
    ribbonCanvas.render();
  }

  function getTransitionSnapshot() {
    const osdReady = Boolean(osdController?.osdPort?.isReady?.());
    const sbPrefs = cameraSync?.getSanbornPrefs?.() || { year: null, matchAngle: false };
    return {
      osdReady,
      osdCenterPx: osdReady ? osdController.osdPort.getCenterPx() : null,
      currentOsdZoom: osdReady ? osdController.osdPort.getZoom() : null,
      sourceNeatline: eraManifest.panoramaNeatline,
      sourceTransform: getUnifiedTransform(),
      sourceBaseOsdZoom: eraManifest.artistCamera?.baseOsdZoom || DEFAULT_BASE_OSD_ZOOM,
      sourceBaseMapZoom: eraManifest.artistCamera?.zoom || DEFAULT_BASE_MAP_ZOOM,
      rightPaneMode: stageLayout?.getRightPaneMode?.() || "none",
      preferredYear: sbPrefs.year ?? null,
      matchAngle: Boolean(sbPrefs.matchAngle),
    };
  }

  function destroy() {
    sessionDestroyed = true;
    setSkylineLoadStatus("");
    appAbort.abort();
    directImageCropper?.destroy?.();
    clearAllReticles();
    showMicroTooltip(null, null, 0, 0);
    jumpStrip?.destroy?.();
    cameraSync?.destroy?.();
    curationController?.destroy?.();
    calibStudio?.destroy?.();
    ribbonCanvas?.destroy?.();
    searchController?.destroy?.();
    stageLayout?.destroy?.();
    inspector?.destroy?.();
    osdController?.destroy?.();
    lazySanborn?.destroy?.();
    lazySkyline?.destroy?.();
  }

  return {
    eraId: resolvedEraId,
    eraManifest,
    streetLattice,
    buildingsPack,
    sanbornAtlas,
    getBuildingIndex: () => buildingIndex,
    getSanbornIndex: () => sanbornIndex,
    getSearchIndex: () => searchIndex,
    isBuildingsFcLoaded: () => buildingsFcHydrated,
    ensureBuildingsFcLoaded,
    sanborn: lazySanborn,
    lazySanborn,
    skyline: lazySkyline,
    lazySkyline,
    osdController,
    ribbonCanvas,
    cameraSync,
    calibrationSession,
    spatialIndex,
    curationController,
    inspector,
    stageLayout,
    searchController,
    setRightPaneMode: stageLayout.setRightPaneMode,
    setSplitViewActive: stageLayout.setSplitViewActive,
    getTransitionSnapshot,
    applyHashChange,
    destroy,
  };
}

const EMPTY_BUILDINGS_FC = Object.freeze({ type: "FeatureCollection", features: [] });

export function createLazyBridgeData({ lostFc, corridorsPack, coreContext, fetchBuildingsFc }) {
  let cachedBuildingsFc = null;
  let inflightPromise = null;
  const bridgeObj = {
    buildingsFc: EMPTY_BUILDINGS_FC,
    lostFc,
    corridorsPack,
    coreContext,
    isBuildingsFcLoaded: () => cachedBuildingsFc !== null,
    loadBuildingsFc() {
      if (cachedBuildingsFc) return Promise.resolve(cachedBuildingsFc);
      if (!inflightPromise) {
        inflightPromise = Promise.resolve()
          .then(() => fetchBuildingsFc())
          .then((fc) => {
            cachedBuildingsFc = fc && Array.isArray(fc.features) ? fc : EMPTY_BUILDINGS_FC;
            bridgeObj.buildingsFc = cachedBuildingsFc;
            return cachedBuildingsFc;
          })
          .catch((err) => {
            inflightPromise = null;
            throw err;
          });
      }
      return inflightPromise;
    },
  };
  return bridgeObj;
}

export async function bootstrapPanoramaApp() {
  const sandbox = createSandboxAdapter(globalThis);
  const offlineManifest = getOfflineAssetManifest(globalThis);
  const outerAbort = new AbortController();
  const outerSignal = outerAbort.signal;
  const switcherEl = document.getElementById("era-switcher");
  const eraErrorBannerEl = document.getElementById("era-error-banner");
  const eraErrorMsgEl = document.getElementById("era-error-message");
  const eraErrorRetryBtn = document.getElementById("btn-era-error-retry");
  const eraErrorDismissBtn = document.getElementById("btn-era-error-dismiss");
  let failedEraId = null;

  function hideEraErrorBanner() {
    failedEraId = null;
    if (eraErrorBannerEl) eraErrorBannerEl.hidden = true;
    if (eraErrorMsgEl) eraErrorMsgEl.textContent = "";
  }

  function showEraErrorBanner(targetEraId) {
    failedEraId = targetEraId ? String(targetEraId) : null;
    if (!eraErrorBannerEl || !eraErrorMsgEl) return;
    const label = failedEraId ? `${failedEraId} panorama` : "requested panorama";
    eraErrorMsgEl.textContent = `Could not load the ${label} dataset. Your current view was preserved.`;
    eraErrorBannerEl.hidden = false;
  }

  const lifecycle = createEraLifecycleManager({
    registry: ERA_MANIFEST_REGISTRY,
    defaultEraId: DEFAULT_ERA_ID,
    sandbox,
    fetchEraPacks: async (_eraId, entry, { signal }) => {
      const [eraManifest, streetLattice, buildingsPack, sanbornAtlas] = await Promise.all([
        fetchJson(entry.manifestUrl, { signal }),
        fetchJson(entry.latticeUrl, { signal }),
        fetchJson(entry.buildingsUrl, { signal }),
        fetchJson(entry.sanbornUrl, { signal }),
      ]);
      return { eraManifest, streetLattice, buildingsPack, sanbornAtlas };
    },
    fetchBridgeData: async () => {
      const [lostFc, corridorsPack, coreContext] = await Promise.all([
        fetchJson("public/data/atlas_bridge/core_lost.geojson"),
        fetchJson("public/data/atlas_bridge/core_corridors.json"),
        fetchJson("public/data/atlas_bridge/core_context.json"),
      ]);
      return createLazyBridgeData({
        lostFc,
        corridorsPack,
        coreContext,
        fetchBuildingsFc: () => fetchJson("public/data/atlas_bridge/core_buildings.geojson"),
      });
    },
    createSharedCropResolver: () =>
      offlineManifest ? createOfflineIiifCropResolver({ manifest: offlineManifest }) : null,
    buildTargetTransform: (packs) =>
      createCalibrationSession(packs.eraManifest.gcps, {
        neatline: packs.eraManifest.panoramaNeatline,
      }).getTransform(),
    onBeforeEraSwitch: () => {
      hideEraErrorBanner();
      switcherEl?.classList?.add?.("is-loading");
    },
    onSwitchCanceled: () => {
      switcherEl?.classList?.remove?.("is-loading");
    },
    onSwitchError: (err, { targetEraId }) => {
      switcherEl?.classList?.remove?.("is-loading");
      showEraErrorBanner(targetEraId);
      console.error(`[Panorama Houston] Failed to switch to era ${targetEraId}:`, err);
    },
    mountEra: ({
      eraId,
      eraPacks,
      bridgeData,
      sandbox: sharedSandbox,
      writeHash,
      offlineCropResolver,
      initialParsedHash,
    }) =>
      mountPanoramaEraSession({
        eraId,
        eraPacks,
        bridgeData,
        sandbox: sharedSandbox,
        writeHash,
        offlineManifest,
        offlineCropResolver,
        initialParsedHash,
      }),
    onEraMounted: (_eraId, sessionHandle) => {
      hideEraErrorBanner();
      switcherEl?.classList?.remove?.("is-loading");
      globalThis.__PANORAMA_APP__ = {
        ...sessionHandle,
        switchEra: (nextEraId, opts) => lifecycle.switchEra(nextEraId, opts),
        destroy: () => {
          outerAbort.abort();
          lifecycle.destroy();
        },
      };
    },
  });

  eraErrorRetryBtn?.addEventListener(
    "click",
    () => {
      const retryEra = failedEraId;
      if (!retryEra) return;
      lifecycle.switchEra(retryEra).catch((err) => {
        console.error(`[Panorama Houston] Era retry error (${retryEra}):`, err);
      });
    },
    { signal: outerSignal }
  );

  eraErrorDismissBtn?.addEventListener("click", () => hideEraErrorBanner(), { signal: outerSignal });

  if (switcherEl) {
    switcherEl.addEventListener(
      "click",
      (ev) => {
        const btn = ev.target?.closest?.(".era-switch-btn[data-era]");
        const targetEra = btn?.dataset?.era;
        if (!targetEra) return;
        lifecycle.switchEra(targetEra).catch((err) => {
          console.error(`[Panorama Houston] Era switch error (${targetEra}):`, err);
        });
      },
      { signal: outerSignal }
    );
  }

  window.addEventListener(
    "hashchange",
    (ev) => {
      const rawHash = extractHashFromChangeEvent(ev, () => sandbox.readLocationHash());
      lifecycle.handleHashChange(rawHash).catch((err) => {
        console.error("[Panorama Houston] Hash route error:", err);
      });
    },
    { signal: outerSignal }
  );

  await lifecycle.bootInitial();
  return globalThis.__PANORAMA_APP__;
}

if (typeof document !== "undefined" && document.getElementById("split-stage")) {
  bootstrapPanoramaApp().catch((err) => {
    console.error("[Panorama Houston] Initialization error:", err);
  });
}
