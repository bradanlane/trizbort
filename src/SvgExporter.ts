import { Map, Box, Room, Note, Block, Connector } from "./models";
import { connectorCrossings, connectorMiddle, pointAlong } from "./util/ConnectorGeometry";
import { Direction, LineStyle, RoomShape, ConnectorType, Values } from "./enums";
import { MarkdownParser, TextSegment } from "./util/MarkdownParser";
import { TextAlign } from "./drawing/IScreen";
import { DrawContext } from "./drawing/drawContext";
//import * as opentype from 'opentype.js';

type SvgTextAnchor = 'start' | 'middle' | 'end';
type SvgTextBaselineMode = 'middle' | 'bottom';

//
// The SvgExporter exports the map to an SVG file.
//
export class SvgExporter {
  private map: Map;
  private left: number;
  private top: number;
  private width: number;
  private height: number;
  private padding: number = 50;

  // Embedded background image payload and intrinsic dimensions.
  // If empty/zero, export falls back to plain color background only.
  private backgroundDataUrl = '';
  private backgroundWidth = 0;
  private backgroundHeight = 0;
  private backgroundExportFailed = false;
  //private loadedFonts = new globalThis.Map<string, opentype.Font>();

  public constructor(map: Map) {
    this.map = map;
  }

  private isHandDrawnEnabled(): boolean {
    return !!this.map.settings.basic.handdrawn;
  }

  private getEffectiveFontFamily(): string {
    return this.isHandDrawnEnabled() ? 'danielbd' : this.map.settings.basic.fontFamily;
  }

  private handDrawnFilterAttribute(): string {
    // Compatibility: many non-browser SVG tools (including some Inkscape
    // versions/configurations) do not reliably apply filter effects.
    // Hand-drawn appearance is generated directly in path geometry.
    return '';
  }

  private shouldOutlineText(): boolean {
    return !!this.map.settings.basic.svgTextAsOutlines;
  }

  //
  // Export the current map to an SVG file.
  //
  public async export(): Promise<boolean> {
    this.download(await this.createSvg());
    return !this.backgroundExportFailed;
  }

  //
  // Create the SVG for the current map, as text. With embedFonts, the
  // fonts are embedded (as base64 woff2), so the file shows correctly
  // anywhere. The PDF exporter leaves them out: it embeds its own.
  //
  public async createSvg(embedFonts: boolean = true): Promise<string> {
    this.backgroundExportFailed = false;

    // Load fonts as base64
    const fontStyles = embedFonts ? await this.loadFonts() : '';

    // Load optional background image as embedded data URL so the SVG is
    // self-contained and does not rely on remote assets after download.
    await this.loadBackgroundImage();

    if((this.map.settings.grid.backgroundUrl || '').trim() && !this.backgroundDataUrl) {
      this.backgroundExportFailed = true;
    }

    // Calculate bounding box after background dimensions are known so
    // export area includes either object or background extents.
    this.calculateBounds();

    // Generate SVG content
	const svg = this.generateSvg(fontStyles);
	// TODO need to deal with what happens if background export failed
	// most likely option is to return an empty SVG
    return svg;
  }

  // Fetch the configured background image and cache it as a data URL.
  // Failures are intentionally non-fatal so SVG export still succeeds.
  private async loadBackgroundImage(): Promise<void> {
    this.backgroundDataUrl = '';
    this.backgroundWidth = 0;
    this.backgroundHeight = 0;

    const url = (this.map.settings.grid.backgroundUrl || '').trim();
    if (!url) return;

    try {
      const response = await fetch(url);
      if (!response.ok) return;

      const blob = await response.blob();
      this.backgroundDataUrl = await this.blobToBase64(blob);

      const objectUrl = URL.createObjectURL(blob);
      try {
        const dims = await this.getImageDimensions(objectUrl);
        this.backgroundWidth = dims.width;
        this.backgroundHeight = dims.height;
      } finally {
        URL.revokeObjectURL(objectUrl);
      }
    } catch {
      // If the image fails to load, keep exporting without it.
    }
  }


  private isSameOrigin(path: string) {
    try {
      const url = new URL(path, window.location.href);
      return url.origin === window.location.origin;
    } catch {
      return false;
    }
  }

  // Resolve intrinsic image dimensions for correct scaled placement.
  private getImageDimensions(url: string): Promise<{ width: number, height: number }> {
    return new Promise((resolve, reject) => {
      const image = new Image();
      image.onload = () => {
        resolve({ width: image.naturalWidth, height: image.naturalHeight });
      };
      image.onerror = () => reject(new Error('Could not load image dimensions'));
      image.src = url;
    });
  }

  //
  // Load fonts and convert to base64 for embedding.
  //
  private async loadFonts(): Promise<string> {
    const fonts: { name: string, url: string, weight: string, style: string }[] = [
      { name: 'danielbd', url: 'fonts/danielbd.woff2', weight: 'normal', style: 'normal' },
      { name: 'Roboto', url: 'fonts/roboto-v20-latin-regular.woff2', weight: '400', style: 'normal' }
    ];

    const fontFaces: string[] = [];

    for (const font of fonts) {
      try {
        const response = await fetch(font.url);
        if (response.ok) {
          const blob = await response.blob();
          const base64 = await this.blobToBase64(blob);
          fontFaces.push(`
      @font-face {
        font-family: '${font.name}';
        src: url(${base64}) format('woff2');
        font-weight: ${font.weight};
        font-style: ${font.style};
      }`);
        }
      } catch (e) {
        // Font not available, skip it
        console.warn(`Could not load font: ${font.name}`);
      }
    }

    return fontFaces.join('\n');
  }

  //
  // Convert a Blob to a base64 data URL.
  //
  private blobToBase64(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onloadend = () => resolve(reader.result as string);
      reader.onerror = reject;
      reader.readAsDataURL(blob);
    });
  }

  //
  // Calculate the bounding box of all elements.
  //
  private calculateBounds() {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    this.map.elements.forEach((model) => {
      if (model instanceof Box) {
        if (model.x < minX) minX = model.x;
        if (model.y < minY) minY = model.y;
        if (model.x + model.width > maxX) maxX = model.x + model.width;
        if (model instanceof Room) {
          for (const o of this.objectLines(model)) {
            const w = this.textWidth(o.text, o.size);
            if (o.x + w > maxX) maxX = o.x + w;
            if (o.y + o.size / 2 > maxY) maxY = o.y + o.size / 2;
          }
        }
        if (model.y + model.height > maxY) maxY = model.y + model.height;
      } else if (model instanceof Connector) {
        // Include connector endpoints
        const points = this.getConnectorPoints(model);
        points.forEach(p => {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        });
      }
    });

    // Handle empty map
    if (minX === Infinity) {
      minX = 0;
      minY = 0;
      maxX = 100;
      maxY = 100;
    }

    // Expand object bounds with background bounds (if present).
    const backgroundBounds = this.getBackgroundBounds();
    if (backgroundBounds) {
      minX = Math.min(minX, backgroundBounds.minX);
      minY = Math.min(minY, backgroundBounds.minY);
      maxX = Math.max(maxX, backgroundBounds.maxX);
      maxY = Math.max(maxY, backgroundBounds.maxY);
    }

    this.left = minX - this.padding;
    this.top = minY - this.padding;
    this.width = maxX - minX + this.padding * 2;
    this.height = maxY - minY + this.padding * 2;
  }

  // Get background image bounds in world coordinates (centered at 0,0).
  private getBackgroundBounds() {
    if (!this.backgroundDataUrl || this.backgroundWidth <= 0 || this.backgroundHeight <= 0) {
      return null;
    }

    const scalePercent = Number(this.map.settings.grid.backgroundScale ?? 100);
    const clampedScalePercent = Math.min(400, Math.max(0, scalePercent));
    if (clampedScalePercent <= 0) return null;

    // Export uses the same centered placement as render: background is
    // anchored around world origin and scaled by backgroundScale.
    const scale = clampedScalePercent / 100;
    const drawWidth = this.backgroundWidth * scale;
    const drawHeight = this.backgroundHeight * scale;

    return {
      minX: -drawWidth / 2,
      minY: -drawHeight / 2,
      maxX: drawWidth / 2,
      maxY: drawHeight / 2
    };
  }

  //
  // Get all points of a connector for bounds calculation.
  //
  private getConnectorPoints(conn: Connector): { x: number, y: number }[] {
    const points: { x: number, y: number }[] = [];

    if (conn.dockStart) {
      const pos = conn.dockStart.directionToPos(conn.startDir, false);
      points.push(pos);
    } else {
      points.push({ x: conn.startX, y: conn.startY });
    }

    if (conn.dockEnd) {
      const pos = conn.dockEnd.directionToPos(conn.endDir, false);
      points.push(pos);
    } else {
      points.push({ x: conn.endX, y: conn.endY });
    }

    // Bends, and the stalks (which may be long) leading to them.
    if (conn.hasVertices()) {
      points.push(...connectorMiddle(conn));
    }
    // A curve can bulge outside its end points; its control points bound it.
    else if (conn.isCurve && points.length == 2) {
      const dist = Math.hypot(points[1].x - points[0].x, points[1].y - points[0].y) * conn.curveStrength
        + conn.stalk;
      if (conn.dockStart) {
        const v = Direction.toCardinalVector(conn.startDir);
        points.push({ x: points[0].x + v.x * dist, y: points[0].y + v.y * dist });
      }
      if (conn.dockEnd) {
        const v = Direction.toCardinalVector(conn.endDir);
        points.push({ x: points[1].x + v.x * dist, y: points[1].y + v.y * dist });
      }
    }

    return points;
  }

  //
  // Generate the complete SVG markup.
  //
  private generateSvg(fontStyles: string): string {
    const parts: string[] = [];

    // SVG header
    parts.push(`<?xml version="1.0" encoding="UTF-8"?>`);
    parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${this.left} ${this.top} ${this.width} ${this.height}" width="${this.width}" height="${this.height}">`);

    // Embedded fonts and optional hand-drawn filter.
    if (fontStyles || this.isHandDrawnEnabled()) {
      parts.push(`  <defs>`);

      if (fontStyles) {
        parts.push(`    <style type="text/css">`);
        parts.push(fontStyles);
        parts.push(`    </style>`);
      }

      if (this.isHandDrawnEnabled()) {
        // Mild displacement gives exported SVG a sketched look that better
        // matches canvas hand-drawn rendering.
        parts.push(`    <filter id="handdrawn-rough" x="-5%" y="-5%" width="110%" height="110%">`);
        parts.push(`      <feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="1" seed="7" result="noise"/>`);
        parts.push(`      <feDisplacementMap in="SourceGraphic" in2="noise" scale="0.8" xChannelSelector="R" yChannelSelector="G"/>`);
        parts.push(`    </filter>`);
      }

      parts.push(`  </defs>`);
    }

    // Background color
    parts.push(`  <rect x="${this.left}" y="${this.top}" width="${this.width}" height="${this.height}" fill="${this.map.settings.grid.background}"/>`);

    // Optional background image, centered on map origin like in editor view.
    if (this.backgroundDataUrl && this.backgroundWidth > 0 && this.backgroundHeight > 0) {
      const scalePercent = Number(this.map.settings.grid.backgroundScale ?? 100);
      const clampedScalePercent = Math.min(400, Math.max(0, scalePercent));
      const opacityPercent = Number(this.map.settings.grid.backgroundOpacity ?? 100);
      const opacity = Math.min(100, Math.max(0, opacityPercent)) / 100;

      if (clampedScalePercent > 0 && opacity > 0) {
        const scale = clampedScalePercent / 100;
        const drawWidth = this.backgroundWidth * scale;
        const drawHeight = this.backgroundHeight * scale;
        const x = -drawWidth / 2;
        const y = -drawHeight / 2;

        parts.push(`  <image x="${x}" y="${y}" width="${drawWidth}" height="${drawHeight}" href="${this.backgroundDataUrl}" opacity="${opacity}" preserveAspectRatio="none"/>`);
      }
    }

    // Draw blocks first (behind everything)
    this.map.elements.forEach((model) => {
      if (model instanceof Block) {
        parts.push(this.renderBlock(model));
      }
    });

    // Draw connectors (behind rooms but above blocks)
    this.map.elements.forEach((model) => {
      if (model instanceof Connector) {
        parts.push(this.renderConnector(model));
      }
    });

    // Draw rooms and notes
    this.map.elements.forEach((model) => {
      if (model instanceof Room) {
        parts.push(this.renderRoom(model));
      } else if (model instanceof Note) {
        parts.push(this.renderNote(model));
      }
    });

    parts.push(`</svg>`);

    return parts.join('\n');
  }

  //
  // Convert LineStyle to SVG stroke-dasharray.
  //
  private lineStyleToDashArray(style: LineStyle): string {
    const arr = LineStyle.toArray(style);
    return arr.length > 0 ? arr.join(',') : 'none';
  }

  //
  // Hand-drawn style: run the same DrawContext the editor uses, but record its
  // moveTo/quadraticCurveTo calls as SVG path data instead of drawing on a canvas.
  // Seeded with the element's id, like the editor, so the wobble is stable.
  //
  private get handdrawn(): boolean {
    return !!this.map.settings.basic.handdrawn;
  }

  private hdPath(seed: number, x0: number, y0: number, draw: (dc: DrawContext) => void): string {
    // DrawContext continues from the canvas's current point; an SVG path must start with M.
    const d: string[] = [`M ${x0} ${y0}`];
    const recorder = {
      moveTo: (x: number, y: number) => d.push(`M ${x} ${y}`),
      quadraticCurveTo: (cx: number, cy: number, x: number, y: number) => d.push(`Q ${cx} ${cy} ${x} ${y}`),
    };
    const dc = new DrawContext(recorder as any);
    dc.seed(seed);
    draw(dc);
    return d.join(' ');
  }

  // Outline of a box: hand-drawn when the map asks for it, otherwise the exact shape.
  private getOutlinePath(box: Box): string {
    if (!this.handdrawn) return this.getShapePath(box);
    const { x, y, width: w, height: h } = box;
    const r = Math.min(box.rounding || 0, w / 4, h / 4);
    const start = box.shape == RoomShape.Ellipse ? [x + w, y + h / 2] : box.shape == RoomShape.Octagon ? [x, y + h * 0.25] : [x + r, y];
    return this.hdPath(box.id, start[0], start[1], (dc) => {
      switch (box.shape) {
        case RoomShape.Ellipse: dc.hdEllipse(x + w / 2, y + h / 2, w / 2, h / 2); break;
        case RoomShape.Octagon: dc.hdOctagon(x, y, w, h); break;
        default: dc.hdRoundedRect(x, y, w, h, r);
      }
    });
  }

  //
  // Generate SVG shape path for a box (room/note/block).
  //
  private getShapePath(box: Box): string {
    if (this.isHandDrawnEnabled()) {
      return this.getHandDrawnShapePath(box);
    }

    const x = box.x;
    const y = box.y;
    const w = box.width;
    const h = box.height;
    const r = Math.min(box.rounding || 0, w / 4, h / 4);

    switch (box.shape) {
      case RoomShape.Ellipse:
        const cx = x + w / 2;
        const cy = y + h / 2;
        const rx = w / 2;
        const ry = h / 2;
        return `M ${cx - rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx + rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx - rx} ${cy} Z`;

      case RoomShape.Octagon:
        // As Canvas.octagon: corners cut by a quarter of the width and a quarter of the height.
        const cx4 = w * 0.25, cy4 = h * 0.25;
        return `M ${x} ${y + cy4} L ${x + cx4} ${y} L ${x + w - cx4} ${y} L ${x + w} ${y + cy4} L ${x + w} ${y + h - cy4} L ${x + w - cx4} ${y + h} L ${x + cx4} ${y + h} L ${x} ${y + h - cy4} Z`;

      default: // Rectangle with optional rounding
        if (r > 0) {
          // Circular corners, as Canvas.roundedRect draws them with arcTo.
          return `M ${x + r} ${y} L ${x + w - r} ${y} A ${r} ${r} 0 0 1 ${x + w} ${y + r} L ${x + w} ${y + h - r} A ${r} ${r} 0 0 1 ${x + w - r} ${y + h} L ${x + r} ${y + h} A ${r} ${r} 0 0 1 ${x} ${y + h - r} L ${x} ${y + r} A ${r} ${r} 0 0 1 ${x + r} ${y} Z`;
        }
        return `M ${x} ${y} L ${x + w} ${y} L ${x + w} ${y + h} L ${x} ${y + h} Z`;
    }
  }

  private createSeededRandom(seed: number): () => number {
    let state = (seed >>> 0) || 1;
    return () => {
      state |= 0;
      state = (state + 0x6D2B79F5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  private roughLineCommands(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rand: () => number,
    includeMove = false
  ): string {
    const dx = x1 - x0;
    const dy = y1 - y0;
    const len = Math.hypot(dx, dy);
    const steps = Math.max(2, Math.ceil(len / 22));
    const nx = len > 0 ? -dy / len : 0;
    const ny = len > 0 ? dx / len : 0;
    const amp = Math.min(2.8, Math.max(0.5, len * 0.025));

    const commands: string[] = [];
    if (includeMove) {
      commands.push(`M ${x0} ${y0}`);
    }

    for (let i = 1; i <= steps; i++) {
      const t0 = (i - 1) / steps;
      const t1 = i / steps;
      const xm = x0 + dx * ((t0 + t1) * 0.5);
      const ym = y0 + dy * ((t0 + t1) * 0.5);
      const ex = x0 + dx * t1;
      const ey = y0 + dy * t1;

      const jitter = (rand() - 0.5) * 2 * amp;
      const cx = xm + nx * jitter;
      const cy = ym + ny * jitter;

      commands.push(`Q ${cx} ${cy} ${ex} ${ey}`);
    }

    return commands.join(' ');
  }

  private roughPolylinePath(points: Array<{ x: number, y: number }>, seed: number, closed: boolean): string {
    if (points.length < 2) return '';
    const rand = this.createSeededRandom(seed);
    const commands: string[] = [];

    commands.push(this.roughLineCommands(points[0].x, points[0].y, points[1].x, points[1].y, rand, true));

    for (let i = 1; i < points.length - 1; i++) {
      commands.push(this.roughLineCommands(points[i].x, points[i].y, points[i + 1].x, points[i + 1].y, rand, false));
    }

    if (closed) {
      commands.push(this.roughLineCommands(points[points.length - 1].x, points[points.length - 1].y, points[0].x, points[0].y, rand, false));
      commands.push('Z');
    }

    return commands.join(' ');
  }

  private roughEllipsePath(cx: number, cy: number, rx: number, ry: number, seed: number): string {
    const rand = this.createSeededRandom(seed);
    const steps = 24;
    const jitterScale = Math.min(2.4, Math.max(0.6, Math.min(rx, ry) * 0.03));
    const points: Array<{ x: number, y: number }> = [];

    for (let i = 0; i < steps; i++) {
      const t = (i / steps) * Math.PI * 2;
      const radial = 1 + ((rand() - 0.5) * 2 * (jitterScale / Math.max(1, Math.min(rx, ry))));
      points.push({
        x: cx + Math.cos(t) * rx * radial,
        y: cy + Math.sin(t) * ry * radial
      });
    }

    return this.roughPolylinePath(points, seed + 17, true);
  }

  private getHandDrawnShapePath(box: Box): string {
    const x = box.x;
    const y = box.y;
    const w = box.width;
    const h = box.height;
    const seed = box.id * 131 + 17;

    if (box.shape === RoomShape.Ellipse) {
      return this.roughEllipsePath(x + w / 2, y + h / 2, w / 2, h / 2, seed);
    }

    if (box.shape === RoomShape.Octagon) {
      const cut = Math.min(w, h) * 0.25;
      const points = [
        { x: x + cut, y },
        { x: x + w - cut, y },
        { x: x + w, y: y + cut },
        { x: x + w, y: y + h - cut },
        { x: x + w - cut, y: y + h },
        { x: x + cut, y: y + h },
        { x, y: y + h - cut },
        { x, y: y + cut }
      ];
      return this.roughPolylinePath(points, seed, true);
    }

    const rectPoints = [
      { x, y },
      { x: x + w, y },
      { x: x + w, y: y + h },
      { x, y: y + h }
    ];
    return this.roughPolylinePath(rectPoints, seed, true);
  }

  private sampleQuadratic(
    x0: number,
    y0: number,
    cx: number,
    cy: number,
    x1: number,
    y1: number,
    count = 14
  ): Array<{ x: number, y: number }> {
    const points: Array<{ x: number, y: number }> = [];
    for (let i = 0; i <= count; i++) {
      const t = i / count;
      const mt = 1 - t;
      points.push({
        x: mt * mt * x0 + 2 * mt * t * cx + t * t * x1,
        y: mt * mt * y0 + 2 * mt * t * cy + t * t * y1
      });
    }
    return points;
  }

  private sampleCubic(
    x0: number,
    y0: number,
    cx1: number,
    cy1: number,
    cx2: number,
    cy2: number,
    x1: number,
    y1: number,
    count = 18
  ): Array<{ x: number, y: number }> {
    const points: Array<{ x: number, y: number }> = [];
    for (let i = 0; i <= count; i++) {
      const t = i / count;
      const mt = 1 - t;
      points.push({
        x: mt * mt * mt * x0 + 3 * mt * mt * t * cx1 + 3 * mt * t * t * cx2 + t * t * t * x1,
        y: mt * mt * mt * y0 + 3 * mt * mt * t * cy1 + 3 * mt * t * t * cy2 + t * t * t * y1
      });
    }
    return points;
  }

  //
  // Escape text for XML.
  //
  private escapeXml(text: string): string {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');
  }

  //
  // Get SVG style attributes for a text segment.
  //
  private getSegmentStyle(segment: TextSegment): string {
    const styles: string[] = [];
    if (segment.bold) {
      styles.push('font-weight="bold"');
    }
    if (segment.italic) {
      styles.push('font-style="italic"');
    }
    return styles.length > 0 ? ' ' + styles.join(' ') : '';
  }

  private markdownToPlainText(text: string): string {
    return MarkdownParser.parse(text).map(segment => segment.text).join('');
  }

  private getOutlineFont(fontFamily: string): opentype.Font | null {
    const family = (fontFamily || '').trim().toLowerCase();
    if (family && this.loadedFonts.has(family)) {
      return this.loadedFonts.get(family);
    }

    const effective = this.getEffectiveFontFamily().toLowerCase();
    if (this.loadedFonts.has(effective)) {
      return this.loadedFonts.get(effective);
    }

    if (this.loadedFonts.has('roboto')) {
      return this.loadedFonts.get('roboto');
    }

    return null;
  }

  private buildOutlinedTextPath(
    text: string,
    x: number,
    y: number,
    fontSize: number,
    fontFamily: string,
    anchor: SvgTextAnchor,
    baselineMode: SvgTextBaselineMode = 'middle'
  ): string | null {
    if (!text) return null;

    const font = this.getOutlineFont(fontFamily);
    if (!font || !font.unitsPerEm) return null;

    try {
      const width = font.getAdvanceWidth(text, fontSize, { kerning: true });
      let drawX = x;
      if (anchor === 'middle') drawX -= width / 2;
      else if (anchor === 'end') drawX -= width;

      const scale = fontSize / font.unitsPerEm;
      let baselineY = y;

      if (baselineMode === 'middle') {
        const middleOffset = ((font.ascender + font.descender) / 2) * scale;
        baselineY = y + middleOffset;
      } else {
        // Canvas TextBaseline.Bottom positions y at the text bottom edge.
        // Convert that to a font baseline for glyph path generation.
        baselineY = y + font.descender * scale;
      }

      const path = font.getPath(text, drawX, baselineY, fontSize, { kerning: true });
      const pathData = path.toPathData(3);
      if (!pathData || /NaN|Infinity/.test(pathData)) return null;
      return pathData;
    } catch {
      return null;
    }
  }

  private renderPlainText(
    text: string,
    x: number,
    y: number,
    fontSize: number,
    fontFamily: string,
    color: string,
    anchor: SvgTextAnchor = 'middle',
    baselineMode: SvgTextBaselineMode = 'middle'
  ): string {
    if (!text) return '';

    if (this.shouldOutlineText()) {
      const outlined = this.buildOutlinedTextPath(text, x, y, fontSize, fontFamily, anchor, baselineMode);
      if (outlined) {
        return `    <path d="${outlined}" fill="${color}" stroke="none"/>`;
      }
    }

    const dominantBaseline = baselineMode === 'bottom' ? 'text-after-edge' : 'middle';
    return `    <text x="${x}" y="${y}" text-anchor="${anchor}" dominant-baseline="${dominantBaseline}" fill="${color}" font-size="${fontSize}" font-family="${fontFamily}">${this.escapeXml(text)}</text>`;
  }

  private lineHeight(fontSize: number): number {
    return Math.ceil(fontSize) + 1;
  }

  private measureTextWidth(text: string, fontSize: number, fontFamily: string): number {
    if (!text) return 0;

    const font = this.getOutlineFont(fontFamily);
    if (font) {
      return font.getAdvanceWidth(text, fontSize, { kerning: true });
    }

    // Fallback approximation when font metrics are unavailable.
    return text.length * fontSize * 0.6;
  }

  private wrapSegments(segments: TextSegment[], maxWidth: number, fontSize: number, fontFamily: string): TextSegment[][] {
    const safeWidth = Math.max(50, maxWidth);
    const lines: TextSegment[][] = [];
    let currentLine: TextSegment[] = [];
    let currentWidth = 0;

    for (const segment of segments) {
      const words = segment.text.split(' ');

      for (let i = 0; i < words.length; i++) {
        const word = words[i];
        const wordWithSpace = i < words.length - 1 ? `${word} ` : word;
        const wordWidth = this.measureTextWidth(wordWithSpace, fontSize, fontFamily);

        if (currentWidth + wordWidth > safeWidth && currentLine.length > 0) {
          lines.push(currentLine);
          currentLine = [];
          currentWidth = 0;
        }

        if (currentLine.length > 0) {
          const last = currentLine[currentLine.length - 1];
          if (last.bold === segment.bold && last.italic === segment.italic) {
            last.text += (last.text.endsWith(' ') || last.text === '' ? '' : ' ') + wordWithSpace;
          } else {
            currentLine.push({ text: wordWithSpace, bold: segment.bold, italic: segment.italic });
          }
        } else {
          currentLine.push({ text: wordWithSpace, bold: segment.bold, italic: segment.italic });
        }

        currentWidth += wordWidth;
      }
    }

    if (currentLine.length > 0) {
      lines.push(currentLine);
    }

    for (const line of lines) {
      if (line.length > 0) {
        line[line.length - 1].text = line[line.length - 1].text.trimEnd();
      }
    }

    return lines.length > 0 ? lines : [[{ text: '', bold: false, italic: false }]];
  }

  private wrapMarkdownText(text: string, maxWidth: number, fontSize: number, fontFamily: string): TextSegment[][] {
    const paragraphs = text.split('\n');
    const wrapped: TextSegment[][] = [];

    for (const paragraph of paragraphs) {
      if (paragraph.trim() === '') {
        wrapped.push([{ text: '', bold: false, italic: false }]);
        continue;
      }

      const segments = MarkdownParser.parse(paragraph);
      wrapped.push(...this.wrapSegments(segments, maxWidth, fontSize, fontFamily));
    }

    return wrapped;
  }

  private splitMarkdownLines(text: string): TextSegment[][] {
    const lines = text.split('\n');
    return lines.length > 0
      ? lines.map(line => MarkdownParser.parse(line))
      : [[{ text: '', bold: false, italic: false }]];
  }

  private renderSegmentLine(
    segments: TextSegment[],
    x: number,
    y: number,
    fontSize: number,
    fontFamily: string,
    color: string,
    anchor: SvgTextAnchor,
    baselineMode: SvgTextBaselineMode = 'middle'
  ): string {
    const plain = segments.map(segment => segment.text).join('');

    if (this.shouldOutlineText()) {
      return this.renderPlainText(plain, x, y, fontSize, fontFamily, color, anchor, baselineMode);
    }

    const dominantBaseline = baselineMode === 'bottom' ? 'text-after-edge' : 'middle';
    let result = `    <text x="${x}" y="${y}" text-anchor="${anchor}" dominant-baseline="${dominantBaseline}" fill="${color}" font-size="${fontSize}" font-family="${fontFamily}">`;
    for (const segment of segments) {
      const style = this.getSegmentStyle(segment);
      if (style) {
        result += `<tspan${style}>${this.escapeXml(segment.text)}</tspan>`;
      } else {
        result += this.escapeXml(segment.text);
      }
    }
    result += `</text>`;
    return result;
  }

  private renderWrappedCenteredText(
    parts: string[],
    text: string,
    x: number,
    y: number,
    width: number,
    height: number,
    fontSize: number,
    fontFamily: string,
    color: string
  ): void {
    const lines = this.wrapMarkdownText(text, width, fontSize, fontFamily);
    const lineHeight = this.lineHeight(fontSize);
    const startY = y - (lines.length - 1) * lineHeight / 2 + height / 2;
    const xPos = x + width / 2;

    lines.forEach((line, index) => {
      parts.push(this.renderSegmentLine(line, xPos, startY + index * lineHeight, fontSize, fontFamily, color, 'middle'));
    });
  }

  private renderWrappedAlignedText(
    parts: string[],
    text: string,
    x: number,
    y: number,
    width: number,
    height: number,
    fontSize: number,
    fontFamily: string,
    color: string,
    align: TextAlign
  ): void {
    let horizontalPadding = 0;
    let availableWidth = width;

    if (align !== TextAlign.Center) {
      horizontalPadding = 4;
      availableWidth -= horizontalPadding;
    }

    const lines = this.wrapMarkdownText(text, availableWidth, fontSize, fontFamily);
    const lineHeight = this.lineHeight(fontSize);
    const startY = y - (lines.length - 1) * lineHeight / 2 + height / 2;

    const anchor: SvgTextAnchor = align === TextAlign.Left ? 'start' : align === TextAlign.Right ? 'end' : 'middle';
    const xPos = align === TextAlign.Left
      ? x + horizontalPadding
      : align === TextAlign.Right
        ? (x + availableWidth) - horizontalPadding
        : x + availableWidth / 2;

    lines.forEach((line, index) => {
      parts.push(this.renderSegmentLine(line, xPos, startY + index * lineHeight, fontSize, fontFamily, color, anchor));
    });
  }

  private renderWrappedBottomCenteredText(
    parts: string[],
    text: string,
    x: number,
    y: number,
    width: number,
    height: number,
    fontSize: number,
    fontFamily: string,
    color: string
  ): void {
    const lines = this.wrapMarkdownText(text, width, fontSize, fontFamily);
    const lineHeight = this.lineHeight(fontSize);
    const xPos = x + width / 2;
    const startBaselineY = y + height - (lines.length - 1) * lineHeight;

    lines.forEach((line, index) => {
      parts.push(this.renderSegmentLine(line, xPos, startBaselineY + index * lineHeight, fontSize, fontFamily, color, 'middle', 'bottom'));
    });
  }

  //
  // Render a single line of text with markdown support.
  //
  private renderMarkdownText(text: string, x: number, y: number, fontSize: number, fontFamily: string, color: string): string {
    if (this.shouldOutlineText()) {
      return this.renderPlainText(this.markdownToPlainText(text), x, y, fontSize, fontFamily, color, 'middle');
    }

    const segments = MarkdownParser.parse(text);
    let result = `    <text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="middle" fill="${color}" font-size="${fontSize}" font-family="${fontFamily}">`;

    for (const segment of segments) {
      const style = this.getSegmentStyle(segment);
      if (style) {
        result += `<tspan${style}>${this.escapeXml(segment.text)}</tspan>`;
      } else {
        result += this.escapeXml(segment.text);
      }
    }

    result += `</text>`;
    return result;
  }

  //
  // Estimate the width of a text in pixels. SVG output has no canvas to
  // measure with, so use average glyph widths (as a fraction of the font size)
  // for a proportional sans-serif font.
  //
  //
  // Width of text in the map's font. Measured on a canvas with the same font
  // the editor uses (as Canvas.textWidth does), so text wraps exactly as in
  // the editor. Falls back to an estimate if no canvas is available.
  //
  private measureContext: CanvasRenderingContext2D = null;

  private textWidth(text: string, fontSize: number, bold: boolean = false): number {
    if (!this.measureContext) this.measureContext = document.createElement('canvas').getContext('2d');
    if (this.measureContext) {
      this.measureContext.font = `${bold ? 'bold ' : ''}${fontSize}px ${this.map.settings.basic.fontFamily}`;
      return this.measureContext.measureText(text).width;
    }
    let w = 0;
    for (const ch of text) {
      if ("iljI.,:;'!|".includes(ch)) w += 0.28;
      else if ("ftr()[] -\"".includes(ch)) w += 0.36;
      else if ("mwMW@".includes(ch)) w += 0.85;
      else if (ch >= 'A' && ch <= 'Z') w += 0.66;
      else w += 0.54;
    }
    // danielbd (the hand-drawn style's font) runs wider than a regular sans-serif
    const fontFactor = this.map.settings.basic.fontFamily.includes('danielbd') ? 1.25 : 1;
    return w * fontSize * fontFactor * (bold ? 1.08 : 1);
  }

  //
  // Word-wrap text (with markdown) into lines no wider than maxWidth,
  // respecting explicit line breaks. Mirrors Canvas.drawText.
  //
  private wrapText(text: string, maxWidth: number, fontSize: number): TextSegment[][] {
    if (maxWidth < 50) maxWidth = 50;
    const lines: TextSegment[][] = [];
    for (const paragraph of text.split('\n')) {
      if (paragraph.trim() === '') {
        lines.push([{ text: '', bold: false, italic: false }]);
        continue;
      }
      let line: TextSegment[] = [];
      let width = 0;
      for (const segment of MarkdownParser.parse(paragraph)) {
        const words = segment.text.split(' ');
        for (let i = 0; i < words.length; i++) {
          const word = i < words.length - 1 ? words[i] + ' ' : words[i];
          const ww = this.textWidth(word.trimEnd(), fontSize, segment.bold);
          if (width + ww > maxWidth && line.length > 0) {
            lines.push(line);
            line = [];
            width = 0;
          }
          const last = line[line.length - 1];
          if (last && last.bold === segment.bold && last.italic === segment.italic) {
            last.text += word;
          } else {
            line.push({ text: word, bold: segment.bold, italic: segment.italic });
          }
          width += this.textWidth(word, fontSize, segment.bold);
        }
      }
      if (line.length > 0) lines.push(line);
    }
    // Remove trailing spaces at line ends.
    lines.forEach(l => { if (l.length) l[l.length - 1].text = l[l.length - 1].text.trimEnd(); });
    return lines;
  }

  //
  // Render word-wrapped text (with markdown) centred on (cx, cy).
  //
  private renderWrappedText(text: string, cx: number, cy: number, maxWidth: number, fontSize: number,
                            fontFamily: string, color: string): string {
    const lines = this.wrapText(text, maxWidth, fontSize);
    const lineHeight = Math.ceil(fontSize) + 1;
    let y = cy - (lines.length - 1) * lineHeight / 2;
    const out: string[] = [];
    for (const segments of lines) {
      let t = `    <text x="${cx}" y="${y}" text-anchor="middle" dominant-baseline="middle" fill="${color}" font-size="${fontSize}" font-family="${fontFamily}">`;
      for (const segment of segments) {
        const style = this.getSegmentStyle(segment);
        t += style ? `<tspan${style}>${this.escapeXml(segment.text)}</tspan>` : this.escapeXml(segment.text);
      }
      out.push(t + `</text>`);
      y += lineHeight;
    }
    return out.join('\n');
  }

  //
  // Render a room to SVG.
  //
  // The room's objects (and their contents, indented) as text lines, placed as RoomView.drawObjects does.
  private objectLines(room: Room): { text: string, x: number, y: number, size: number }[] {
    // Same font size, position and line spacing as RoomView.drawObjects.
    const size = this.map.settings.basic.fontSize * 0.7;  // RoomView.OBJECT_FONT_FACTOR (label size)
    const lines: { text: string, x: number, y: number, size: number }[] = [];
    let y = room.y + room.height + 14;
    const walk = (objs: any[], x: number) => {
      for (const obj of objs || []) {
        lines.push({ text: obj.name, x, y, size });
        y += 14;
        walk(obj.content, x + 10);
      }
    };
    walk(room.objects, room.x + room.width * 0.8);
    return lines;
  }

  private renderRoom(room: Room): string {
    const parts: string[] = [];
    const path = this.getShapePath(room);
    const dashArray = this.lineStyleToDashArray(room.lineStyle);
    const groupFilter = this.handDrawnFilterAttribute();

    parts.push(`  <g class="room">`);

    // Start room / end room glow: the room's shape grown by the room margin, as the editor draws it (RoomView)
    const glow = room.isStartRoom() ? Values.COLOR_STARTROOM : room.endroom ? Values.COLOR_ENDROOM : null;
    if (glow) {
      const m = Values.DIMEN_ROOM_MARGIN;
      const grown = { x: room.x - m, y: room.y - m, width: room.width + m * 2, height: room.height + m * 2,
                      rounding: room.rounding, shape: room.shape } as Box;
      parts.push(`    <path d="${this.getShapePath(grown)}" fill="${glow}" stroke="none"/>`);
    }

    // Fill
    parts.push(`    <path d="${path}" fill="${room.fillColor}" stroke="none"/>`);

    // Darkness indicator (diagonal stripe in top-right)
    if (room.dark) {
      const darkColor = this.map.settings.room.darkColor;
      // As in RoomView: darknessSize % of the room's shorter side.
      const stripeSize = Math.min(room.width, room.height) * this.map.settings.room.darknessSize / 100;
      parts.push(`    <clipPath id="dark-clip-${room.id}">`);
      parts.push(`      <path d="${path}"/>`);
      parts.push(`    </clipPath>`);
      parts.push(`    <polygon points="${room.x + room.width - stripeSize},${room.y} ${room.x + room.width},${room.y} ${room.x + room.width},${room.y + stripeSize}" fill="${darkColor}" clip-path="url(#dark-clip-${room.id})"/>`);
    }

    // Border
    if (room.lineStyle !== LineStyle.None) {
      const strokeDash = dashArray !== 'none' ? ` stroke-dasharray="${dashArray}"` : '';
      parts.push(`    <path d="${this.getOutlinePath(room)}" fill="none" stroke="${room.borderColor}" stroke-width="${room.lineWidth}"${strokeDash}/>`);
    }

    // Room name with markdown wrapping support (matches canvas drawText behavior).
    const fontSize = this.map.settings.basic.fontSize;
    const fontFamily = this.map.settings.basic.fontFamily;
    const cx = room.x + room.width / 2;
    const cy = room.y + room.height / 2;

    // Name and subtitle wrap to the full room width, as in RoomView (Canvas.drawText).
    parts.push(this.renderWrappedText(room.name, cx, cy, room.width, fontSize, fontFamily, room.nameColor));

    // Subtitle with markdown support, word-wrapped and aligned to the bottom (like the editor)
    if (room.subtitle) {
      const subtitleSize = fontSize * 0.8;
      const lines = this.wrapText(room.subtitle, room.width, subtitleSize).length;
      const lineHeight = Math.ceil(subtitleSize) + 1;
      const sy = room.y + room.height - 5 - lineHeight / 2 - (lines - 1) * lineHeight / 2;
      parts.push(this.renderWrappedText(room.subtitle, cx, sy, room.width, subtitleSize, fontFamily, room.subtitleColor));
    }

    // Objects in the room: a left-aligned list below the room's bottom right, as the editor draws it (RoomView)
    for (const o of this.objectLines(room)) {
      let t = '';
      for (const segment of MarkdownParser.parse(o.text)) {
        const style = this.getSegmentStyle(segment);
        t += style ? `<tspan${style}>${this.escapeXml(segment.text)}</tspan>` : this.escapeXml(segment.text);
      }
      parts.push(`    <text x="${o.x}" y="${o.y}" dominant-baseline="middle" fill="${room.nameColor}" font-size="${o.size}" font-family="${fontFamily}">${t}</text>`);
    }

    parts.push(`  </g>`);

    return parts.join('\n');
  }

  //
  // Render a note to SVG.
  //
  private renderNote(note: Note): string {
    const parts: string[] = [];
    const path = this.getShapePath(note);
    const dashArray = this.lineStyleToDashArray(note.lineStyle);
    const groupFilter = this.handDrawnFilterAttribute();

    parts.push(`  <g class="note"${groupFilter}>`);

    // Fill
    parts.push(`    <path d="${path}" fill="${note.fillColor}" stroke="none"/>`);

    // Fold corner (diagonal line in corner)
    const foldSize = Values.DIMEN_NOTE_FOLD;  // constant, as in NoteView
    parts.push(`    <line x1="${note.x + note.width - foldSize}" y1="${note.y}" x2="${note.x + note.width}" y2="${note.y + foldSize}" stroke="${note.borderColor}" stroke-width="${note.lineWidth / 2}"/>`);

    // Border
    if (note.lineStyle !== LineStyle.None) {
      const strokeDash = dashArray !== 'none' ? ` stroke-dasharray="${dashArray}"` : '';
      parts.push(`    <path d="${this.getOutlinePath(note)}" fill="none" stroke="${note.borderColor}" stroke-width="${note.lineWidth}"${strokeDash}/>`);
    }

    // Text with markdown wrapping support (matches canvas drawText behavior).
    const fontSize = this.map.settings.basic.fontSize;
    const fontFamily = this.map.settings.basic.fontFamily;
    const cx = note.x + note.width / 2;
    const cy = note.y + note.height / 2;

	// TODO implement alignment based on note.alignment
	/*	code from branch which has not yet be merged into upstream
    const noteTextAlign = this.map.settings.note.alignment;
    const textAnchor = noteTextAlign === TextAlign.Left ? 'start' : noteTextAlign === TextAlign.Right ? 'end' : 'middle';
    const textX = noteTextAlign === TextAlign.Left ? note.x : noteTextAlign === TextAlign.Right ? note.x + note.width : note.x + note.width / 2;
	*/
    // Word-wrapped to the note's width, as NoteView draws it (Canvas.drawText)
    parts.push(this.renderWrappedText(note.text, cx, cy, note.width, fontSize, fontFamily, note.textColor));

    parts.push(`  </g>`);

    return parts.join('\n');
  }

  //
  // Render a block to SVG.
  //
  private renderBlock(block: Block): string {
    const parts: string[] = [];
    const path = this.getShapePath(block);
    const dashArray = this.lineStyleToDashArray(block.lineStyle);
    const groupFilter = this.handDrawnFilterAttribute();

    parts.push(`  <g class="block"${groupFilter}>`);

    // Fill
    parts.push(`    <path d="${path}" fill="${block.fillColor}" stroke="none"/>`);

    // Border
    if (block.lineStyle !== LineStyle.None) {
      const strokeDash = dashArray !== 'none' ? ` stroke-dasharray="${dashArray}"` : '';
      parts.push(`    <path d="${this.getOutlinePath(block)}" fill="none" stroke="${block.borderColor}" stroke-width="${block.lineWidth}"${strokeDash}/>`);
    }

    parts.push(`  </g>`);

    return parts.join('\n');
  }

  //
  // Render a connector to SVG.
  //
  private renderConnector(conn: Connector): string {
    const parts: string[] = [];
    const dashArray = this.lineStyleToDashArray(conn.lineStyle);
    const groupFilter = this.handDrawnFilterAttribute();

    // Get start and end points
    let startX: number, startY: number, endX: number, endY: number;
    let startDir: Direction, endDir: Direction;

    if (conn.dockStart) {
      const pos = conn.dockStart.directionToPos(conn.startDir, false);
      startX = pos.x;
      startY = pos.y;
      startDir = conn.startDir;
    } else {
      startX = conn.startX;
      startY = conn.startY;
      startDir = conn.startDir;
    }

    if (conn.dockEnd) {
      const pos = conn.dockEnd.directionToPos(conn.endDir, false);
      endX = pos.x;
      endY = pos.y;
      endDir = conn.endDir;
    } else {
      endX = conn.endX;
      endY = conn.endY;
      endDir = conn.endDir;
    }

    parts.push(`  <g class="connector"${groupFilter}>`);

    // Same geometry as ConnectorView: a docked end has a stalk that leaves the
    // room in its direction; the line (or curve) runs between the stalk ends.
    const settings = this.map.settings.connector;
    const stalkEnd = (room: Room, dir: Direction) => {
      const r = room.directionToPos(dir, true);
      const v = Direction.toCardinalVector(dir);
      return { x: r.x + v.x * conn.stalk, y: r.y + v.y * conn.stalk };
    };
    const dockStartX = startX, dockStartY = startY, dockEndX = endX, dockEndY = endY;
    if (conn.dockStart) ({ x: startX, y: startY } = stalkEnd(conn.dockStart, startDir));
    if (conn.dockEnd) ({ x: endX, y: endY } = stalkEnd(conn.dockEnd, endDir));

    // Points along the path, for arrows and labels (fraction t of the way).
    let pointAt = (t: number) => ({ x: startX + (endX - startX) * t, y: startY + (endY - startY) * t,
                                     a: Math.atan2(endY - startY, endX - startX) });

    let pathD = conn.dockStart ? `M ${dockStartX} ${dockStartY} L ${startX} ${startY}` : `M ${startX} ${startY}`;
    // the same path as hand-drawn strokes (used when the map is hand-drawn)
    const hd: ((dc: DrawContext) => void)[] = [];
    if (conn.dockStart) hd.push(dc => dc.hdLine(dockStartX, dockStartY, startX, startY));
    if (conn.hasVertices()) {
      // Straight lines through the bends (as ConnectorView).
      const middle = connectorMiddle(conn);
      for (let i = 1; i < middle.length; i++) {
        const a = middle[i - 1], b = middle[i];
        pathD += ` L ${b.x} ${b.y}`;
        hd.push(dc => dc.hdLine(a.x, a.y, b.x, b.y));
      }
      pointAt = (t: number) => pointAlong(middle, t);
    }
    else if (conn.isCurve && (conn.dockStart || conn.dockEnd)) {
      const dist = Math.sqrt((endX - startX) ** 2 + (endY - startY) ** 2) * conn.curveStrength;
      if (conn.dockStart && conn.dockEnd) {
        const v1 = Direction.toCardinalVector(startDir), v2 = Direction.toCardinalVector(endDir);
        const c1x = startX + v1.x * dist, c1y = startY + v1.y * dist;
        const c2x = endX + v2.x * dist, c2y = endY + v2.y * dist;
        pathD += ` C ${c1x} ${c1y} ${c2x} ${c2y} ${endX} ${endY}`;
        hd.push(dc => dc.hdBezier3(startX, startY, c1x, c1y, c2x, c2y, endX, endY));
        pointAt = (t: number) => {
          const u = 1 - t;
          const x = u*u*u*startX + 3*u*u*t*c1x + 3*u*t*t*c2x + t*t*t*endX;
          const y = u*u*u*startY + 3*u*u*t*c1y + 3*u*t*t*c2y + t*t*t*endY;
          const dx = 3*u*u*(c1x - startX) + 6*u*t*(c2x - c1x) + 3*t*t*(endX - c2x);
          const dy = 3*u*u*(c1y - startY) + 6*u*t*(c2y - c1y) + 3*t*t*(endY - c2y);
          return { x, y, a: Math.atan2(dy, dx) };
        };
      } else {
        const v = Direction.toCardinalVector(conn.dockStart ? startDir : endDir);
        const cx = (conn.dockStart ? startX : endX) + v.x * dist;
        const cy = (conn.dockStart ? startY : endY) + v.y * dist;
        pathD += ` Q ${cx} ${cy} ${endX} ${endY}`;
        hd.push(dc => dc.hdBezier2(startX, startY, cx, cy, endX, endY));
        pointAt = (t: number) => {
          const u = 1 - t;
          const x = u*u*startX + 2*u*t*cx + t*t*endX;
          const y = u*u*startY + 2*u*t*cy + t*t*endY;
          return { x, y, a: Math.atan2(2*u*(cy - startY) + 2*t*(endY - cy), 2*u*(cx - startX) + 2*t*(endX - cx)) };
        };
      }
    } else {
      pathD += ` L ${endX} ${endY}`;
      hd.push(dc => dc.hdLine(startX, startY, endX, endY));
    }
    if (conn.dockEnd) pathD += ` L ${dockEndX} ${dockEndY}`;
    if (conn.dockEnd) hd.push(dc => dc.hdLine(endX, endY, dockEndX, dockEndY));
    if (this.handdrawn) pathD = this.hdPath(conn.id, dockStartX, dockStartY, dc => hd.forEach(f => f(dc)));

    const strokeDash = dashArray !== 'none' ? ` stroke-dasharray="${dashArray}"` : '';
    // Gaps where connectors in front cross this one: a clip path covering
    // the whole map, with a hole (wound the other way) at each crossing.
    let clip = '';
    const crossings = connectorCrossings(this.map, conn);
    if (crossings.length) {
      const x0 = this.left, y0 = this.top, x1 = this.left + this.width, y1 = this.top + this.height;
      let d = `M ${x0} ${y0} H ${x1} V ${y1} H ${x0} Z`;
      for (const c of crossings) {
        d += ` M ${c.x + c.r} ${c.y} A ${c.r} ${c.r} 0 1 0 ${c.x - c.r} ${c.y} A ${c.r} ${c.r} 0 1 0 ${c.x + c.r} ${c.y} Z`;
      }
      parts.push(`    <clipPath id="gaps-${conn.id}"><path d="${d}" clip-rule="evenodd"/></clipPath>`);
      clip = ` clip-path="url(#gaps-${conn.id})"`;
    }

    parts.push(`    <path d="${pathD}" fill="none" stroke="${conn.color}" stroke-width="${conn.lineWidth}" stroke-linecap="round" stroke-linejoin="round"${strokeDash}${clip}/>`);

    const p1 = pointAt(0.1), p2 = pointAt(0.9), pc = pointAt(0.5);

    // One-way arrows, near both ends (as in the editor)
    if (conn.oneWay) {
      for (const p of [p1, p2]) {
        parts.push(`    <polygon points="${this.getArrowPoints(p.x, p.y, p.a, settings.arrowSize)}" fill="${conn.color}"/>`);
      }
    }

    const fontFamily = this.map.settings.basic.fontFamily;
    const baseSize = this.map.settings.basic.fontSize;

    // Start/end labels and the connector name share one smaller size
    const labelSize = baseSize * 0.7;

    // Connector name label: a pill sized to the smaller text (as ConnectorView)
    if (conn.name) {
      const textWidth = this.textWidth(conn.name, labelSize);
      const padX = Math.round(labelSize * 0.35), h = Math.round(labelSize * 1.45);
      parts.push(`    <rect x="${pc.x - textWidth / 2 - padX}" y="${pc.y - h / 2 - 0.5}" width="${textWidth + padX * 2}" height="${h}" fill="#fff" stroke="#000" stroke-width="1" rx="3"/>`);
      parts.push(`    <text x="${pc.x}" y="${pc.y}" text-anchor="middle" dominant-baseline="middle" fill="#333" font-size="${labelSize}" font-family="${fontFamily}">${this.escapeXml(conn.name)}</text>`);
	  // TODO does the connector 'name' text wrap?
	  /* this is the AI generated code but it may not correctly use the newer fot handing in SVGs
      const midX = (startX + endX) / 2;
      const midY = (startY + endY) / 2;
      const fontSize = this.map.settings.basic.fontSize * 0.7;
      const fontFamily = this.getEffectiveFontFamily();
      const maxWidth = Math.max(0, conn.nameMaxWidth || 0);
      const padding = 4;
      const rawTextWidth = this.measureTextWidth(conn.name, fontSize, fontFamily);
      const textAreaWidth = maxWidth > 0 ? Math.min(rawTextWidth, maxWidth) : rawTextWidth;
      const lineHeight = this.lineHeight(fontSize);
      const wrappedLines = maxWidth > 0
        ? this.wrapMarkdownText(conn.name, textAreaWidth, fontSize, fontFamily)
        : this.splitMarkdownLines(conn.name);
      const textAreaHeight = wrappedLines.length * lineHeight;

      const labelW = textAreaWidth + padding * 2;
      const labelH = textAreaHeight + padding * 2;
      const labelX = midX - labelW / 2;
      const labelY = midY - labelH / 2;

      if (this.isHandDrawnEnabled()) {
        const labelPath = this.roughPolylinePath([
          { x: labelX, y: labelY },
          { x: labelX + labelW, y: labelY },
          { x: labelX + labelW, y: labelY + labelH },
          { x: labelX, y: labelY + labelH }
        ], conn.id * 313 + 43, true);
        parts.push(`    <path d="${labelPath}" fill="white" stroke="black" stroke-width="1"/>`);
      } else {
        parts.push(`    <rect x="${labelX}" y="${labelY}" width="${labelW}" height="${labelH}" fill="white" stroke="black" stroke-width="1" rx="3"/>`);
      }

      const lineStartY = labelY + padding + lineHeight / 2;
      wrappedLines.forEach((line, index) => {
        parts.push(this.renderSegmentLine(line, midX, lineStartY + index * lineHeight, fontSize, fontFamily, '#000000', 'middle'));
      });
	  */
    }

    // Start and end labels (up/dn/in/out or custom), beside the line near each end
    const startText = conn.startLabel ? conn.startLabel : ConnectorType.toString(conn.startType);
    const endText = conn.endLabel ? conn.endLabel : ConnectorType.toString(conn.endType);
    if (startText) {
      const x = p1.x + Math.cos(p1.a - Math.PI / 2) * conn.labelDistance;
      const y = p1.y + Math.sin(p1.a - Math.PI / 2) * conn.labelDistance;
      parts.push(`    <text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="middle" fill="${conn.color}" font-size="${labelSize}" font-family="${fontFamily}">${this.escapeXml(startText)}</text>`);
    }
    if (endText) {
      const x = p2.x + Math.cos(p2.a + Math.PI / 2) * conn.labelDistance;
      const y = p2.y + Math.sin(p2.a + Math.PI / 2) * conn.labelDistance;
      parts.push(`    <text x="${x}" y="${y}" text-anchor="middle" dominant-baseline="middle" fill="${conn.color}" font-size="${labelSize}" font-family="${fontFamily}">${this.escapeXml(endText)}</text>`);
    }

    parts.push(`  </g>`);

    return parts.join('\n');
  }

  //
  // Get arrow polygon points.
  //
  private getArrowPoints(x: number, y: number, angle: number, size: number): string {
    // Same triangle as ConnectorView.drawArrow: (-s,-s), (-s,s), (s,0), rotated by angle.
    const c = Math.cos(angle), s = Math.sin(angle);
    return [[-size, -size], [-size, size], [size, 0]]
      .map(([px, py]) => `${x + px * c - py * s},${y + px * s + py * c}`).join(' ');
  }

  //
  // Download the SVG as a file.
  //
  private download(svg: string) {
    const blob = new Blob([svg], { type: "image/svg+xml;charset=utf-8" });
    let title = this.map.title;
    if (!title) title = "untitled";

    // Use same download mechanism as PNG export
    if ((navigator as any).msSaveBlob) {
      (navigator as any).msSaveBlob(blob, `${title}.svg`);
    } else {
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${title}.svg`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
    }
  }
}
