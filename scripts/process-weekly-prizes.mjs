import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { resolve } from 'node:path';
import nodemailer from 'nodemailer';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import {
  buildResultPayload,
  assertVerificationMatchesLine,
  calculateLinePrize,
  calculatePrimitivaLinePrize,
  dateKeyToUtc,
  isPersistablePrizeCents,
  normalizeApiResult,
  normalizeVerification,
  previousWeekDrawDates,
  resolveLineElMillionCode,
  scheduledDrawDate,
  sumLinePrizes,
  validateTicketLines,
} from './weekly-prizes-lib.mjs';
import { fallbackPrizePhrase, generatePrizePhrases } from './prize-phrases.mjs';
import { buildPrizeEmailPreview } from './prize-email-format.mjs';
import { calculateEuromillonesLinePrize, EL_MILLON_PRIZE_CENTS, fetchOfficialResult, fetchResultWithFallback } from './official-results.mjs';

const execFileAsync = promisify(execFile);
const root = resolve(process.cwd());
const stateDir = resolve(root, 'var/weekly-prizes');
const statePath = resolve(stateDir, 'state.json');
const apiBaseUrl = 'https://api.loteriasapi.com/api/v1';
const args = parseArgs(process.argv.slice(2));
const readOnlyMode = args.readOnly === true;

loadLocalEnvFiles(resolve(root, '.env.local'));
loadLocalEnvFiles(resolve(root, '.env'));

const required = ['DATABASE_URL'];
if (!readOnlyMode) required.push('DB_SYNC_TOKEN', 'REMOTE_SYNC_BASE_URL');
if (!readOnlyMode && !process.env.RESULTS_SMTP_PASSWORD && !process.env.RESULTS_IMAP_PASSWORD) {
  required.push('RESULTS_SMTP_PASSWORD or RESULTS_IMAP_PASSWORD');
}
const missing = required.filter((key) => !process.env[key]);
if (missing.length > 0) throw new Error(`Faltan variables de configuración: ${missing.join(', ')}`);
if (process.env.DATABASE_URL.startsWith('file:')) throw new Error('DATABASE_URL debe apuntar a PostgreSQL remoto.');

if (readOnlyMode && (!args.game || !args.drawDate || (!args.groupId && !args.groupName))) {
  throw new Error('El modo --read-only requiere --game, --draw-date y --group-id o --group-name.');
}
if (args.resend && (readOnlyMode || !args.game || !args.drawDate || (!args.groupId && !args.groupName))) {
  throw new Error('El modo --resend requiere --game, --draw-date y --group-id o --group-name, y no admite --read-only.');
}
if (args.scheduled && !args.game) {
  throw new Error('El modo --scheduled requiere --game.');
}
if (args.scheduled && args.drawDate) {
  throw new Error('--scheduled y --draw-date no pueden utilizarse juntos.');
}
if (args.drawDate && !/^\d{4}-\d{2}-\d{2}$/.test(args.drawDate)) {
  throw new Error('--draw-date debe usar el formato YYYY-MM-DD.');
}

if (!readOnlyMode) mkdirSync(stateDir, { recursive: true });
const state = readOnlyMode ? { runs: {} } : readState();
const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
const draws = selectDraws(args);

try {
  const targetGroup = args.groupId || args.groupName ? await resolveTargetGroup() : null;
  const reports = [];
  for (const draw of draws) reports.push(await prepareDrawReport(draw, targetGroup));

  if (readOnlyMode) {
    for (const report of reports) await printReadOnlyReport(report);
  } else {
    if (args.resend && reports.some((report) => !state.runs[report.key]?.databaseCompletedAt)) {
      throw new Error('No se reenvía: el sorteo seleccionado no consta como procesado en la base de datos.');
    }
    const pendingReports = reports.filter((report) => !state.runs[report.key]?.databaseCompletedAt);
    if (pendingReports.length > 0) {
      await runBackup('PRE');
      await prisma.$transaction(async (tx) => {
        for (const report of pendingReports) await persistDrawReport(tx, report);
      });
      await runBackup('POST');
      for (const report of pendingReports) {
        state.runs[report.key] = {
          databaseCompletedAt: new Date().toISOString(),
          sentGroups: state.runs[report.key]?.sentGroups ?? {}
        };
      }
      writeState(state);
    }

    for (const report of reports) await sendGroupReports(report);
    console.log(`Weekly prizes: ${draws.length} sorteos procesados.`);
  }
} catch (error) {
  if (!readOnlyMode && !args.resend) await sendOperationalAlert(error);
  throw error;
} finally {
  await prisma.$disconnect();
}

async function prepareDrawReport(draw, targetGroup = null, useOfficialSource = false) {
  const result = useOfficialSource ? await fetchOfficialResult(draw) : await getDrawResult(draw);
  const drawDate = dateKeyToUtc(draw.date);
  const tickets = await prisma.ticket.findMany({
    where: {
      draw: { type: draw.game },
      purchaseStatus: 'CONFIRMED',
      ...(targetGroup ? { groupId: targetGroup.id } : {}),
      OR: [{ checks: { some: { drawDate } } }, { draw: { drawDate } }]
    },
    include: {
      group: { include: { emailRecipients: { where: { enabled: true }, orderBy: { email: 'asc' } } } },
      lines: { include: { numbers: true }, orderBy: { lineIndex: 'asc' } },
      checks: { where: { drawDate } }
    }
  });

  const rows = [];
  for (const ticket of tickets) {
    const validatedTicketLines = validateTicketLines(draw.game, ticket.lines);
    const lineCodes = ticket.lines.map((ticketLine) => ticketLine.elMillionCode);
    const lines = [];
    for (const [linePosition, line] of ticket.lines.entries()) {
      const { numbers, stars } = validatedTicketLines[linePosition];
      const elMillionCode = draw.game === 'EUROMILLONES'
        ? resolveLineElMillionCode({
          lineCode: line.elMillionCode,
          ticketCode: ticket.elMillionCode,
          lineCodes,
          linePosition
        })
        : null;
      let verification = null;
      let officialVerification = null;
      let elMillionMatch = false;
      if (draw.game === 'EUROMILLONES') {
        elMillionMatch = Boolean(elMillionCode && result.elMillionCode && elMillionCode === result.elMillionCode);
        if (result.source === 'SELAE_OFICIAL') {
          officialVerification = calculateEuromillonesLinePrize({ result, numbers, stars, elMillionCode });
        } else {
          try {
            const expectedVerification = calculateEuromillonesLinePrize({ result, numbers, stars });
            verification = assertVerificationMatchesLine({
              verification: normalizeVerification(await apiRequest(`/results/euromillones/check?${new URLSearchParams({ numbers: numbers.join(','), extraNumbers: stars.join(','), ...(result.drawId ? { drawId: result.drawId } : {}) }).toString()}`)),
              numbers,
              stars,
              result,
              expectedPrizeCents: expectedVerification.prizeCents
            });
          } catch (error) {
            console.warn(`Falló la comprobación de Euromillones en loteriasAPI; se repetirá el sorteo con SELAE: ${error instanceof Error ? error.message : String(error)}`);
            return prepareDrawReport(draw, targetGroup, true);
          }
        }
      }
      const primitivaPrize = draw.game === 'PRIMITIVA'
        ? calculatePrimitivaLinePrize({ result, line, numbers })
        : null;
      const basePrizeCents = draw.game === 'PRIMITIVA'
        ? primitivaPrize?.prizeCents ?? null
        : officialVerification?.prizeCents ?? (verification ? calculateLinePrize({ verification, result, game: draw.game, line }) : null);
      const prizeCents = basePrizeCents === null
        ? null
        : basePrizeCents + (elMillionMatch && !officialVerification ? EL_MILLON_PRIZE_CENTS : 0);
      if (prizeCents === null) {
        if (result.source !== 'SELAE_OFICIAL') {
          console.warn('loteriasAPI no devolvió un importe completo; se repetirá el sorteo con SELAE.');
          return prepareDrawReport(draw, targetGroup, true);
        }
        throw new Error(`Importe no determinable para ${draw.game} ${draw.date}, ticket ${ticket.id}, línea ${line.lineIndex}.`);
      }
      if (!isPersistablePrizeCents(prizeCents)) {
        throw new Error(`Importe fuera del rango de base de datos para ${draw.game} ${draw.date}, ticket ${ticket.id}, línea ${line.lineIndex}.`);
      }
      lines.push({
        lineId: line.id,
        lineIndex: line.lineIndex,
        numbers,
        prizeCents,
        category: primitivaPrize?.category ?? officialVerification?.category ?? verification?.category,
        matchesMain: primitivaPrize?.matchesMain ?? officialVerification?.matchesMain ?? verification?.matchesMain,
        matchesExtra: officialVerification?.matchesExtra ?? verification?.matchesExtra,
        matchedNumbers: officialVerification?.matchedNumbers ?? verification?.matchedNumbers ?? numbers.filter((number) => result.numbers.includes(number)),
        matchedExtraNumbers: officialVerification?.matchedExtraNumbers ?? verification?.matchedExtraNumbers ?? [],
        elMillionMatch: officialVerification?.elMillionMatch ?? elMillionMatch,
        reintegroMatch: primitivaPrize?.reintegroMatch ?? false
      });
    }
    const prizeCents = sumLinePrizes(lines);
    if (!isPersistablePrizeCents(prizeCents)) {
      throw new Error(`Importe total del boleto fuera del rango de base de datos para ${draw.game} ${draw.date}, ticket ${ticket.id}.`);
    }
    rows.push({
      ticketId: ticket.id,
      groupId: ticket.groupId,
      group: ticket.group,
      existingCheck: ticket.checks[0] ?? null,
      lines,
      prizeCents
    });
  }

  return {
    key: `${draw.game}/${draw.date}`,
    draw,
    result,
    rows,
    groups: targetGroup
      ? [{ ...targetGroup, rows }]
      : [...new Map(rows.map((row) => [row.groupId, row.group])).values()].map((group) => ({
        ...group,
        rows: rows.filter((row) => row.groupId === group.id)
      }))
  };
}

async function getDrawResult(draw) {
  const fetchPrimary = process.env.LOTERIAS_API_KEY
    ? async () => {
      const path = `/results/${draw.game === 'PRIMITIVA' ? 'primitiva' : 'euromillones'}/date/${draw.date}`;
      return { ...normalizeApiResult(await apiRequest(path), draw.game, draw.date), source: 'LOTERIASAPI' };
    }
    : null;
  const result = await fetchResultWithFallback({ draw, fetchPrimary });
  if (result.source === 'SELAE_OFICIAL') {
    console.warn(`Resultado y premios obtenidos de SELAE (web oficial): ${draw.game} ${draw.date}.`);
  }
  return result;
}

async function resolveTargetGroup() {
  const where = args.groupId ? { id: args.groupId } : { name: args.groupName };
  const groups = await prisma.group.findMany({
    where,
    select: {
      id: true,
      name: true,
      balanceTrackingEnabled: true,
      emailRecipients: {
        where: { enabled: true },
        orderBy: { email: 'asc' },
        select: { email: true }
      }
    }
  });
  if (groups.length === 0) throw new Error(`No existe un grupo que coincida con: ${args.groupId ?? args.groupName}.`);
  if (groups.length > 1) throw new Error(`Hay varios grupos con ese nombre; usa --group-id: ${args.groupName}.`);
  return groups[0];
}

async function printReadOnlyReport(report) {
  const group = report.groups[0];
  const balance = group.balanceTrackingEnabled === false
    ? null
    : ((await prisma.groupMovement.aggregate({
      where: { groupId: group.id },
      _sum: { amountCents: true }
    }))._sum.amountCents ?? 0) / 100;
  const total = report.rows.reduce((sum, row) => sum + row.prizeCents, 0) / 100;
  const lines = report.rows.flatMap((row) => row.lines.map((line) => [
    `  Boleto ${row.ticketId}, línea ${line.lineIndex}: ${formatEuro(line.prizeCents / 100)}`,
    line.category ? ` (${line.category})` : ''
  ].join('')));
  console.log([
    `CONSULTA DE PREMIO — ${report.draw.game === 'PRIMITIVA' ? 'LA PRIMITIVA' : 'EUROMILLONES'}`,
    `Grupo: ${group.name}`,
    `Sorteo: ${report.draw.date}`,
    '',
    lines.length > 0 ? lines.join('\n') : '  No hay boletos confirmados para este sorteo.',
    '',
    `Premio total: ${formatEuro(total)}`,
    ...(balance === null ? [] : [`Bote actual: ${formatEuro(balance)}`]),
    '',
    'Modo solo lectura: no se han modificado datos ni enviado correos.'
  ].join('\n'));
}

function formatEuro(value) {
  return value.toLocaleString('es-ES', { style: 'currency', currency: 'EUR' });
}

function selectDraws(options) {
  if (options.scheduled) return [scheduledDrawDate(options.game)];
  if (options.drawDate && options.game) return [{ game: options.game, date: options.drawDate }];
  if (options.drawDate || options.game) throw new Error('--draw-date y --game deben utilizarse juntos.');
  const referenceDate = options.referenceDate ? dateKeyToUtc(options.referenceDate) : new Date();
  return previousWeekDrawDates(referenceDate);
}

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--read-only') options.readOnly = true;
    else if (argument === '--resend') options.resend = true;
    else if (argument === '--scheduled') options.scheduled = true;
    else if (argument === '--reference-date') options.referenceDate = argv[++index];
    else if (argument === '--draw-date') options.drawDate = argv[++index];
    else if (argument === '--group-id') options.groupId = argv[++index];
    else if (argument === '--group-name') options.groupName = argv[++index];
    else if (argument === '--game') {
      const game = String(argv[++index] ?? '').toUpperCase();
      if (game !== 'PRIMITIVA' && game !== 'EUROMILLONES') throw new Error('--game debe ser PRIMITIVA o EUROMILLONES.');
      options.game = game;
    } else if (argument === '--help') {
      console.log('Uso: npm run weekly-prizes:process -- --read-only --game PRIMITIVA --draw-date YYYY-MM-DD --group-name "Nombre"');
      console.log('Reenvío puntual: añadir --resend; solo reenvía para un sorteo ya procesado y el grupo indicado.');
      process.exit(0);
    } else {
      throw new Error(`Argumento no reconocido: ${argument}`);
    }
  }
  return options;
}

async function persistDrawReport(tx, report) {
  const drawDate = dateKeyToUtc(report.draw.date);
  await tx.resultCache.upsert({
    where: { game_drawDate: { game: report.draw.game, drawDate } },
    update: { payload: buildResultPayload(report.result), fetchedAt: new Date() },
    create: { game: report.draw.game, drawDate, payload: buildResultPayload(report.result), fetchedAt: new Date() }
  });

  for (const row of report.rows) {
    const lineResults = row.lines.map((line) => ({
      lineIndex: line.lineIndex,
      matchesMain: line.matchesMain,
      matchesExtra: line.matchesExtra,
      matchedNumbers: line.matchedNumbers,
      matchedExtraNumbers: line.matchedExtraNumbers,
      prizeCents: line.prizeCents,
      category: line.category,
      elMillionMatch: line.elMillionMatch,
      reintegroMatch: line.reintegroMatch
    }));
    const check = await tx.ticketCheck.upsert({
      where: { ticketId_drawDate: { ticketId: row.ticketId, drawDate } },
      update: {
        status: row.prizeCents > 0 ? 'PREMIO' : 'COMPROBADO',
        reason: null,
        winningNumbers: report.result.numbers,
        winningStars: report.result.stars,
        matchesMain: row.lines[0]?.matchesMain ?? 0,
        matchesStars: row.lines[0]?.matchesExtra ?? 0,
        elMillionMatch: row.lines.some((line) => line.elMillionMatch),
        prizeCents: row.prizeCents,
        prizeSource: report.result.source ?? 'LOTERIASAPI',
        lineResults,
        checkedAt: new Date()
      },
      create: {
        ticketId: row.ticketId,
        drawDate,
        status: row.prizeCents > 0 ? 'PREMIO' : 'COMPROBADO',
        winningNumbers: report.result.numbers,
        winningStars: report.result.stars,
        matchesMain: row.lines[0]?.matchesMain ?? 0,
        matchesStars: row.lines[0]?.matchesExtra ?? 0,
        elMillionMatch: row.lines.some((line) => line.elMillionMatch),
        prizeCents: row.prizeCents,
        prizeSource: report.result.source ?? 'LOTERIASAPI',
        lineResults,
        checkedAt: new Date()
      }
    });

    if (row.group.balanceTrackingEnabled !== false && row.prizeCents > 0) {
      await tx.groupMovement.upsert({
        where: { relatedCheckId_type: { relatedCheckId: check.id, type: 'PRIZE' } },
        update: { amountCents: row.prizeCents, occurredAt: new Date(), note: `Premio ${report.result.source ?? 'LOTERIASAPI'} ${report.draw.game} ${report.draw.date}` },
        create: { groupId: row.groupId, type: 'PRIZE', amountCents: row.prizeCents, occurredAt: new Date(), note: `Premio ${report.result.source ?? 'LOTERIASAPI'} ${report.draw.game} ${report.draw.date}`, relatedTicketId: row.ticketId, relatedCheckId: check.id }
      });
    } else if (row.group.balanceTrackingEnabled !== false) {
      await tx.groupMovement.deleteMany({ where: { relatedCheckId: check.id, type: 'PRIZE' } });
    }

    const checks = await tx.ticketCheck.findMany({ where: { ticketId: row.ticketId }, select: { prizeCents: true } });
    await tx.ticket.update({ where: { id: row.ticketId }, data: { status: checks.some((item) => (item.prizeCents ?? 0) > 0) ? 'PREMIO' : 'COMPROBADO' } });
  }
}

async function sendGroupReports(report) {
  const balanceByGroup = new Map((await prisma.groupMovement.groupBy({ by: ['groupId'], where: { groupId: { in: report.groups.map((group) => group.id) } }, _sum: { amountCents: true } })).map((item) => [item.groupId, item._sum.amountCents ?? 0]));
  for (const group of report.groups) {
    const recipients = group.emailRecipients.map((recipient) => recipient.email);
    if (recipients.length === 0) throw new Error(`El grupo ${group.name} no tiene destinatarios activos.`);
    if (!args.resend && state.runs[report.key]?.sentGroups?.[group.id]) continue;
    const total = group.rows.reduce((sum, row) => sum + row.prizeCents, 0);
    const balance = group.balanceTrackingEnabled === false ? null : (balanceByGroup.get(group.id) ?? 0) / 100;
    const preview = buildPrizeEmailPreview({
      game: report.draw.game,
      groupName: group.name,
      drawDate: report.draw.date,
      totalCents: total,
      balanceCents: balance === null ? null : Math.round(balance * 100)
    });
    let phraseByTicket;
    try {
      phraseByTicket = await generatePrizePhrases(group.rows);
    } catch (error) {
      console.warn(`No se pudieron generar las frases de los premios; se usarán respaldos: ${error instanceof Error ? error.message : String(error)}`);
      phraseByTicket = new Map(group.rows.map((row) => [row.ticketId, fallbackPrizePhrase(row.prizeCents)]));
    }
    const text = [
      preview,
      '',
      `INFORME DE PREMIOS — ${report.draw.game === 'PRIMITIVA' ? 'LA PRIMITIVA' : 'EUROMILLONES'}`,
      `Sorteo: ${report.draw.date}`,
      `Grupo: ${group.name}`,
      ...(report.result.source === 'SELAE_OFICIAL' ? ['Fuente de comprobación: SELAE (web oficial)'] : []),
      '',
      ...group.rows.flatMap((row) => [
        `Boleto ${row.ticketId}: ${(row.prizeCents / 100).toFixed(2)} € (${row.lines.map((line) => `línea ${line.lineIndex}: ${(line.prizeCents / 100).toFixed(2)} €`).join(', ')})`,
        `  ${phraseByTicket.get(row.ticketId) ?? fallbackPrizePhrase(row.prizeCents)}`
      ]),
      '',
      `Premio total del grupo: ${(total / 100).toFixed(2)} €`,
      ...(balance === null ? [] : [`Bote actualizado: ${balance.toFixed(2)} €`])
    ].join('\n');
    const html = buildHtmlPrizeReport(report, group, balance, phraseByTicket);
    await sendMail(recipients, `${report.draw.game === 'PRIMITIVA' ? 'La Primitiva' : 'Euromillones'} — ${group.name} — ${formatEuro(total / 100)} — ${report.draw.date}`, text, html);
    state.runs[report.key].sentGroups = { ...(state.runs[report.key].sentGroups ?? {}), [group.id]: new Date().toISOString() };
    writeState(state);
  }
}

async function sendOperationalAlert(error) {
  const recipients = (process.env.RESULTS_ALERT_RECIPIENTS ?? process.env.RESULTS_SMTP_USER ?? '').split(',').map((value) => value.trim()).filter(Boolean);
  if (recipients.length === 0) return;
  try {
    await sendMail(recipients, 'loto-sync — cálculo de sorteo pendiente', `El cálculo automático no pudo completarse. La base de datos puede haberse actualizado si el fallo ocurrió después de la escritura; el estado y los backups permiten reanudarlo de forma idempotente.\n\nMotivo: ${error instanceof Error ? error.message : String(error)}\n\nEl worker reintentará ese sorteo en su siguiente ejecución.`);
  } catch (mailError) {
    console.error(`No se pudo enviar el aviso operativo: ${mailError instanceof Error ? mailError.message : String(mailError)}`);
  }
}

function buildHtmlPrizeReport(report, group, balance, phraseByTicket = new Map()) {
  const gameLabel = report.draw.game === 'PRIMITIVA' ? 'La Primitiva' : 'Euromillones';
  const dateLabel = new Intl.DateTimeFormat('es-ES', { dateStyle: 'long', timeZone: 'UTC' }).format(new Date(`${report.draw.date}T00:00:00.000Z`));
  const total = group.rows.reduce((sum, row) => sum + row.prizeCents, 0) / 100;
  const hasPrize = total > 0;
  const preview = buildPrizeEmailPreview({
    game: report.draw.game,
    groupName: group.name,
    drawDate: report.draw.date,
    totalCents: Math.round(total * 100),
    balanceCents: balance === null ? null : Math.round(balance * 100)
  });
  const resultNumbers = report.result.numbers.map((number) => `<span style="display:inline-block;margin:2px 4px 2px 0;padding:5px 9px;border-radius:999px;background:#e0e7ff;color:#3730a3;font-weight:700;">${escapeHtml(number)}</span>`).join('');
  const resultDetails = (report.draw.game === 'EUROMILLONES'
    ? `<strong>Estrellas:</strong> ${escapeHtml(report.result.stars.join(', ') || 'no indicadas')} · <strong>El Millón:</strong> ${escapeHtml(report.result.elMillionCode ?? 'no indicado')}`
    : `<strong>Complementario:</strong> ${escapeHtml(report.result.complementario ?? 'no indicado')} · <strong>Reintegro:</strong> ${escapeHtml(report.result.reintegro ?? 'no indicado')}`)
    + (report.result.source === 'SELAE_OFICIAL' ? '<br><strong>Fuente de comprobación:</strong> SELAE (web oficial)' : '');
  const ticketSections = group.rows.map((row, ticketIndex) => {
    const lines = row.lines.map((line) => {
      const numbers = line.numbers.map((number) => `<span style="display:inline-block;margin:2px 4px 2px 0;padding:4px 8px;border-radius:999px;background:${line.matchedNumbers.includes(number) ? '#dcfce7' : '#f1f5f9'};color:${line.matchedNumbers.includes(number) ? '#166534' : '#475569'};font-weight:700;">${escapeHtml(number)}</span>`).join('');
      const category = line.category ? `<br><span style="color:#166534;font-weight:700;">${escapeHtml(line.category)}</span>` : '';
      const reintegro = report.draw.game === 'PRIMITIVA' ? `<br><span style="color:${line.reintegroMatch ? '#166534' : '#64748b'};">Reintegro: ${line.reintegroMatch ? 'acertado' : 'no acertado'}</span>` : '';
      const euro = report.draw.game === 'EUROMILLONES' && line.elMillionMatch ? '<br><span style="color:#7c3aed;font-weight:700;">El Millón: acertado</span>' : '';
      return `<tr><td style="padding:12px 0;border-top:1px solid #e2e8f0;vertical-align:top;"><strong>Línea ${line.lineIndex}</strong><div style="margin-top:8px;">${numbers || '<span style="color:#64748b;">sin números</span>'}</div><div style="margin-top:8px;font-size:14px;"><span style="color:#166534;font-weight:700;">Premio:</span> ${formatEuro(line.prizeCents / 100)}${category}${reintegro}${euro}</div></td></tr>`;
    }).join('');
    const phrase = phraseByTicket.get(row.ticketId) ?? fallbackPrizePhrase(row.prizeCents);
    return `<section style="margin:20px 0;padding:16px 18px;border:1px solid #e2e8f0;border-radius:12px;background:#ffffff;"><h3 style="margin:0;color:#0f172a;font-size:17px;">Boleto ${ticketIndex + 1}</h3><p style="margin:4px 0 8px;color:#64748b;font-size:12px;">${escapeHtml(row.ticketId)}</p><table role="presentation" style="width:100%;border-collapse:collapse;">${lines}</table><p style="margin:12px 0 0;color:#0f172a;font-weight:700;text-align:right;">Total del boleto: ${formatEuro(row.prizeCents / 100)}</p><p style="margin:8px 0 0;color:#3730a3;font-size:14px;text-align:right;">${escapeHtml(phrase)}</p></section>`;
  }).join('');
  const balanceSection = balance === null ? '' : `<div style="flex:1;min-width:200px;padding:16px;border-radius:12px;background:#fef3c7;border:1px solid #fcd34d;"><div style="font-size:12px;color:#92400e;text-transform:uppercase;letter-spacing:.5px;">Bote actualizado</div><strong style="display:block;margin-top:4px;font-size:22px;color:#92400e;">${formatEuro(balance)}</strong></div>`;
  return `<!doctype html><html lang="es"><body style="margin:0;background:#f1f5f9;color:#0f172a;font-family:Arial,sans-serif;line-height:1.5;"><div style="display:none!important;visibility:hidden;opacity:0;color:transparent;height:0;width:0;overflow:hidden;mso-hide:all;">${escapeHtml(preview)}</div><div style="max-width:680px;margin:0 auto;padding:24px 14px;"><div style="padding:24px;border-radius:16px 16px 0 0;background:#1e3a8a;color:#ffffff;"><p style="margin:0 0 6px;font-size:12px;letter-spacing:1px;text-transform:uppercase;opacity:.8;">Informe de premios · ${gameLabel}</p><h1 style="margin:0;font-size:26px;">${escapeHtml(group.name)}</h1><p style="margin:6px 0 0;opacity:.9;">Sorteo del ${escapeHtml(dateLabel)}</p></div><div style="padding:20px;background:#ffffff;"><div style="display:flex;gap:12px;flex-wrap:wrap;margin-bottom:18px;"><div style="flex:1;min-width:200px;padding:16px;border-radius:12px;background:${hasPrize ? '#dcfce7' : '#f8fafc'};border:1px solid ${hasPrize ? '#86efac' : '#e2e8f0'};"><div style="font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:.5px;">Premio total del grupo</div><strong style="display:block;margin-top:4px;font-size:22px;color:${hasPrize ? '#166534' : '#334155'};">${formatEuro(total)}</strong></div>${balanceSection}</div><div style="padding:16px;border-radius:12px;background:#eef2ff;"><h2 style="margin:0 0 8px;font-size:16px;color:#3730a3;">Resultado del sorteo</h2><div>${resultNumbers}</div><p style="margin:10px 0 0;font-size:14px;color:#475569;">${resultDetails}</p></div>${ticketSections || '<p style="color:#64748b;">No hay boletos correspondientes a este sorteo.</p>'}<p style="margin:24px 0 0;padding-top:16px;border-top:1px solid #e2e8f0;color:#64748b;font-size:12px;">Informe generado automáticamente por <a href="https://conquense.dev" style="color:#1d4ed8;font-weight:700;">conquense.dev</a>. Consulta tus grupos y boletos en <a href="https://loterias.conquense.dev/" style="color:#1d4ed8;font-weight:700;">loterias.conquense.dev</a>.</p></div></div></body></html>`;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>'"]/g, (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' })[character]);
}

async function sendMail(recipients, subject, text, html = null) {
  const transporter = nodemailer.createTransport({
    host: process.env.RESULTS_SMTP_HOST ?? 'smtp.dondominio.com',
    port: Number(process.env.RESULTS_SMTP_PORT ?? '587'),
    secure: process.env.RESULTS_SMTP_SECURE === 'true',
    requireTLS: true,
    auth: { user: process.env.RESULTS_SMTP_USER ?? 'loto@conquense.dev', pass: process.env.RESULTS_SMTP_PASSWORD ?? process.env.RESULTS_IMAP_PASSWORD }
  });
  await transporter.sendMail({ from: process.env.RESULTS_REPORT_FROM ?? 'loto@conquense.dev', to: recipients, subject, text, ...(html ? { html } : {}) });
}

async function apiRequest(path) {
  const response = await fetch(`${apiBaseUrl}${path}`, { headers: { 'X-API-Key': process.env.LOTERIAS_API_KEY, Accept: 'application/json', 'User-Agent': 'loto-sync/0.1' } });
  if (!response.ok) throw new Error(`loteriasAPI respondió ${response.status} para ${path}.`);
  return response.json();
}

async function runBackup(label) {
  await execFileAsync('npm', ['run', 'backup:db'], { cwd: root, env: process.env, maxBuffer: 2_000_000 });
  console.log(`Backup ${label} correcto.`);
}

function readState() {
  if (!existsSync(statePath)) return { runs: {} };
  const value = JSON.parse(readFileSync(statePath, 'utf8'));
  return value && typeof value === 'object' && value.runs && typeof value.runs === 'object' ? value : { runs: {} };
}

function writeState(value) {
  const temporaryPath = `${statePath}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporaryPath, statePath);
}

function loadLocalEnvFiles(filePath) {
  if (!existsSync(filePath)) return;
  for (const line of readFileSync(filePath, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim();
    const equalIndex = trimmed.indexOf('=');
    if (!trimmed || trimmed.startsWith('#') || equalIndex <= 0) continue;
    const key = trimmed.slice(0, equalIndex).trim();
    let value = trimmed.slice(equalIndex + 1).trim();
    if (process.env[key] !== undefined) continue;
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    process.env[key] = value;
  }
}
