import { formatGoods } from './pod-goods.js';

const width = 1190;
const height = 1684;
const margin = 80;
const blue = '#0b4fbe';
const ink = '#14243c';

export function buildPdf(pages) {
  const encoder = new TextEncoder();
  const parts = [];
  const offsets = [0];
  let size = 0;
  function write(value) {
    const bytes = typeof value === 'string' ? encoder.encode(value) : value;
    parts.push(bytes);
    size += bytes.byteLength;
  }
  function object(id, content) {
    offsets[id] = size;
    write(id + ' 0 obj\n');
    content();
    write('\nendobj\n');
  }
  write('%PDF-1.4\n');
  object(1, () => write('<< /Type /Catalog /Pages 2 0 R >>'));
  object(2, () => write('<< /Type /Pages /Count ' + pages.length + ' /Kids [' +
    pages.map((_, index) => (3 + index * 3) + ' 0 R').join(' ') + '] >>'));
  pages.forEach((jpeg, index) => {
    const page = 3 + index * 3;
    const draw = 'q 595 0 0 842 0 0 cm /PageImage Do Q';
    object(page, () => write('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /PageImage ' +
      (page + 2) + ' 0 R >> >> /Contents ' + (page + 1) + ' 0 R >>'));
    object(page + 1, () => write('<< /Length ' + draw.length + ' >>\nstream\n' + draw + '\nendstream'));
    object(page + 2, () => {
      write('<< /Type /XObject /Subtype /Image /Width ' + width + ' /Height ' + height +
        ' /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ' + jpeg.byteLength + ' >>\nstream\n');
      write(jpeg);
      write('\nendstream');
    });
  });
  const xref = size;
  write('xref\n0 ' + offsets.length + '\n0000000000 65535 f \n');
  for (const offset of offsets.slice(1)) write(String(offset).padStart(10, '0') + ' 00000 n \n');
  write('trailer\n<< /Size ' + offsets.length + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
  return new Blob(parts, { type: 'application/pdf' });
}

async function loadImage(src) {
  const image = new Image();
  image.src = src;
  await image.decode();
  return image;
}

function wrap(ctx, text, max) {
  const lines = [];
  for (const paragraph of text.split(/\r?\n/)) {
    let line = '';
    for (const word of paragraph.trim().split(/\s+/)) {
      const joined = line ? line + ' ' + word : word;
      if (ctx.measureText(joined).width > max && line) {
        lines.push(line);
        line = '';
      }
      if (ctx.measureText(word).width <= max) {
        line = line ? line + ' ' + word : word;
      } else {
        for (const char of word) {
          if (ctx.measureText(line + char).width > max) {
            lines.push(line);
            line = '';
          }
          line += char;
        }
      }
    }
    if (line) lines.push(line);
  }
  return lines;
}

export async function renderDeliveryPages(reference, note, drops, stopTitle) {
  const logo = await loadImage('/assets/oclex-wordmark.svg');
  const sections = [
    { title: 'Collection', name: note.sender, address: note.address, signature: note.signature, goods: note.goods },
    ...drops.map((drop, index) => ({ title: stopTitle(index, drops.length, true), name: drop.receiver,
      address: drop.address, signature: drop.signature, condition: 'Goods received in good condition' }))
  ];
  const pages = [];
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  let cursor;
  let pageNumber = 0;

  function text(value, x, y, font, color = ink) {
    ctx.font = font;
    ctx.fillStyle = color;
    ctx.fillText(value, x, y);
  }

  function startPage() {
    pageNumber++;
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.fillStyle = blue;
    ctx.fillRect(0, 0, width, 16);
    ctx.drawImage(logo, margin, 62, 330, 60);
    text('Same-Day Courier', margin, 154, 'bold 24px sans-serif');
    text('oclex.co.uk  ·  0161 545 45 40  ·  courier@oclex.co.uk', margin, 193, '22px sans-serif');
    text('Proof of delivery', margin, 266, 'bold 45px sans-serif');
    ctx.textAlign = 'right';
    text(reference, width - margin, 266, 'bold 28px sans-serif', blue);
    ctx.textAlign = 'left';
    text(note.job_date, margin, 312, 'bold 25px sans-serif');
    const labelX = margin + ctx.measureText(note.job_date).width + 28;
    text('Driver ref', labelX, 312, '23px sans-serif');
    const referenceX = labelX + ctx.measureText('Driver ref').width + 10;
    ctx.font = 'bold 34px sans-serif';
    const referenceLines = wrap(ctx, note.driver_ref, width - margin - referenceX);
    let y = 312;
    for (const line of referenceLines) {
      text(line, referenceX, y, 'bold 34px sans-serif');
      y += 38;
    }
    y = Math.max(y, 350);
    ctx.font = '23px sans-serif';
    for (const line of wrap(ctx, note.driver_name, width - 2 * margin)) {
      text(line, margin, y, '23px sans-serif');
      y += 28;
    }
    ctx.textAlign = 'right';
    text('Page ' + pageNumber, width - margin, height - 46, '20px sans-serif');
    ctx.textAlign = 'left';
    cursor = y + 22;
  }

  async function finishPage() {
    const jpeg = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', .94));
    if (!jpeg) throw new Error('Could not generate the PDF. Please try again.');
    pages.push(new Uint8Array(await jpeg.arrayBuffer()));
  }

  startPage();
  for (const section of sections) {
    ctx.font = 'bold 27px sans-serif';
    const names = wrap(ctx, section.name.toUpperCase().replace(/\s+/g, ' '), width - 2 * margin - 56);
    ctx.font = '24px sans-serif';
    const addresses = wrap(ctx, section.address.toUpperCase().replace(/\s+/g, ' '), width - 2 * margin - 56);
    const goods = (section.goods || []).flatMap(item => wrap(ctx, formatGoods(item), width - 2 * margin - 56));
    const blockHeight = 222 + (names.length + addresses.length + goods.length) * 32 + (goods.length ? 38 : 0) + (section.condition ? 34 : 0);
    if (cursor + blockHeight > height - margin) {
      await finishPage();
      startPage();
    }
    ctx.fillStyle = '#edf3ff';
    ctx.fillRect(margin, cursor, width - 2 * margin, 54);
    ctx.fillStyle = blue;
    ctx.fillRect(margin, cursor, 6, 54);
    text(section.title, margin + 26, cursor + 36, 'bold 26px sans-serif', blue);
    let y = cursor + 94;
    for (const name of names) {
      text(name, margin + 26, y, 'bold 27px sans-serif');
      y += 32;
    }
    for (const address of addresses) {
      text(address, margin + 26, y, '24px sans-serif');
      y += 32;
    }
    if (goods.length) {
      text('Goods collected', margin + 26, y, 'bold 24px sans-serif');
      y += 38;
      for (const item of goods) {
        text(item, margin + 26, y, '24px sans-serif');
        y += 32;
      }
    }
    if (section.condition) {
      text(section.condition, margin + 26, y, '22px sans-serif', '#215648');
      y += 34;
    }
    const signature = await loadImage(section.signature);
    ctx.drawImage(signature, margin + 26, y, 300, 110);
    ctx.fillStyle = '#c4d0e0';
    ctx.fillRect(margin + 26, y + 110, 300, 2);
    cursor += blockHeight + 20;
  }
  await finishPage();
  return pages;
}

export function saveDeliveryPdf(reference, pages) {
  const url = URL.createObjectURL(buildPdf(pages));
  const link = document.createElement('a');
  link.href = url;
  link.download = reference + '.pdf';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
