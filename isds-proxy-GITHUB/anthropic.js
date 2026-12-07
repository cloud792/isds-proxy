// ─── src/lib/anthropic.js ─────────────────────────────────────────
// Wrapper unico per chiamate all'API Anthropic.
// La chiave viene letta da process.env.ANTHROPIC_API_KEY e NON esce mai da qui.

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
// claude-sonnet-4-5 è stato ritirato il 30/11/2026: sostituto raccomandato claude-sonnet-5-5.
const DEFAULT_MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
// Tetto output. Un JSON SDS completo sta ampiamente sotto i 4000 token;
// 8000 era un margine inutile (non incide sul costo, che si paga sull'output REALE,
// ma un tetto più basso evita risposte troncate anomale e chiarisce l'intento).
// Il nuovo modello conta ~30% di token in più per lo stesso testo: margine alzato.
const MAX_TOKENS = parseInt(process.env.MAX_TOKENS || '12000', 10);
// Estrazione strutturata: ragionamento minimo (più veloce, meno token di output).
const EFFORT = process.env.EXTRACT_EFFORT || 'low';

// Marcatore di versione del prompt: compare nella risposta /extract (campo _prompt_version).
// Serve SOLO per verificare quale build sta girando davvero su Railway.
const PROMPT_VERSION = 'sez-7-10-16-v6-s55';

// Prompt di estrazione SDS (identico a quello del client originale).
// Centralizzato qui in modo che posso aggiornarlo per tutti i clienti con un solo redeploy.
function buildSdsPrompt(filename) {
  return `Sei un esperto di schede di sicurezza (SDS/MSDS) secondo REACH.
Leggi SOLO le sezioni 1, 2, 3, 7, 8, 9, 10, 14, 15, 16 (e l'intestazione/piè di pagina per la data di revisione). Ignora tutto il resto.
IMPORTANTE: se la scheda e' in inglese o altra lingua, TRADUCI SEMPRE in ITALIANO tutti i valori testuali descrittivi (es. stato fisico, colore, odore, usi, misure, DPI, note, denominazioni, condizioni, reattivita'). NON tradurre invece: codici tecnici (H###, EUH###, P###), numeri CAS/CE/Index/ONU, formule, sigle normative, nomi chimici IUPAC ufficiali.
Rispondi SOLO con array JSON valido, senza testo aggiuntivo o backtick.
Non inventare dati: usa "" se non trovato. Per i campi delle SEZ 7 e 10 includi SEMPRE la chiave anche se il valore e' "" (stringa vuota).
COMPATTEZZA (riduce i token di risposta senza perdere dati): per i valori testuali riporta solo l'informazione essenziale, senza riformulare o ripetere il testo della scheda per esteso. Niente preamboli, niente ripetizione del nome del campo nel valore, niente spazi/righe superflue. Non estrarre campi non elencati sotto.

Per ogni prodotto estrai:
SEZ 1: nome_prodotto, codice_prodotto, numero_cas, numero_ce, numero_index, fornitore_nome, fornitore_indirizzo, fornitore_telefono, uso_raccomandato, numero_emergenza
SEZ 2: segnale_pericolo(solo:Pericolo|Avvertenza|Non classificato|""), pittogrammi, frasi_h, frasi_euh, frasi_p, altri_pericoli
SEZ 3: tipo_sostanza(Sostanza|Miscela|""), sostanze(array di oggetti con: nome,numero_cas,numero_ce,numero_index,concentrazione,classificazione), additivi
SEZ 7: stoccaggio_condizioni, stoccaggio_temperatura, stoccaggio_incompatibili, manipolazione_precauzioni, manipolazione_condizioni_evitare
SEZ 8: vlep, misure_ingegneristiche, dpi_respiratorio, dpi_mani, dpi_occhi, dpi_corpo, dpi_note
SEZ 9: stato_fisico, colore, odore, ph, punto_ebollizione, punto_fusione, punto_infiammabilita, densita, solubilita, pressione_vapore, viscosita
SEZ 10: reattivita, stabilita_chimica, reazioni_pericolose, condizioni_da_evitare, materiali_incompatibili, prodotti_decomposizione
SEZ 14: numero_onu, denominazione_spedizione, classe_adr, gruppo_imballaggio, pericoli_ambientali, codice_tunnel, trasporto_note
SEZ 15: reg_reach, reg_seveso
SEZ 16 / INTESTAZIONE: data_revisione_sds — la data di emissione o ultima revisione della scheda di sicurezza. Cercala nella sezione 16, nell'intestazione o nel piè di pagina (spesso indicata come "Data di revisione", "Revisione", "Data di compilazione", "Data di emissione", "Versione del", "Rev."). Riportala SEMPRE nel formato numerico GG/MM/AAAA (es. 15/03/2024). Se trovi solo mese e anno, usa 01/MM/AAAA. Se non la trovi, usa "".

CLASSIFICAZIONE CHIMICA (per analisi incompatibilita') — in aggiunta, deduci dai dati della scheda:
famiglie_chimiche: array con le famiglie a cui appartiene il prodotto, SOLO tra questi valori esatti: ["acido_forte","acido_debole","base_forte","base_debole","ossidante","riducente","infiammabile","comburente","perossido","metallo_reattivo","composto_organico","solvente_organico","alogenato","cianuro","ipoclorito","nitrato","sale_inorganico","gas_compresso","tossico","corrosivo","acqua_reattivo"]. Scegli solo quelle davvero pertinenti in base a pH, frasi H, composizione, reattivita'. Usa [] se non determinabile.
famiglie_incompatibili: array con le famiglie (stesso elenco sopra) che la scheda indica come incompatibili con questo prodotto (dalla sez 10 "materiali incompatibili"). [] se non indicato.
seveso_categoria: se la sez 15 cita il D.Lgs 105/2015 (Seveso) o categorie Seveso (es. P5a, H2, E1...), riportale; altrimenti "".

File: ${filename}`;
}

// Messaggi mostrati al cliente: mai nomi di fornitori, chiavi o costi.
const CLIENT_MSG = {
  CFG:   'Servizio di estrazione non configurato. Contatta l\u2019assistenza ERIS (codice CFG).',
  NET:   'Servizio di estrazione momentaneamente non raggiungibile. Riprova tra qualche minuto (codice NET).',
  CRD:   'Servizio di estrazione momentaneamente sospeso. Contatta l\u2019assistenza ERIS (codice CRD).',
  KEY:   'Servizio di estrazione non autorizzato. Contatta l\u2019assistenza ERIS (codice KEY).',
  MOD:   'Servizio di estrazione da aggiornare. Contatta l\u2019assistenza ERIS (codice MOD).',
  BIG:   'Il PDF \u00e8 troppo grande o ha troppe pagine. Prova con un file pi\u00f9 leggero (codice BIG).',
  RATE:  'Troppe richieste in poco tempo. Attendi un minuto e riprova (codice RATE).',
  BUSY:  'Servizio di estrazione temporaneamente occupato. Riprova tra poco (codice BUSY).',
  LONG:  'La scheda \u00e8 troppo lunga per un\u2019unica elaborazione. Riprova o contatta l\u2019assistenza (codice LONG).',
  REF:   'Il documento non pu\u00f2 essere elaborato. Verifica che sia una scheda di sicurezza (codice REF).',
  PARSE: 'Non \u00e8 stato possibile leggere i dati della scheda. Riprova (codice PARSE).'
};
function clientError(code, status) {
  const err = new Error(CLIENT_MSG[code] || ('Errore durante l\u2019estrazione (codice ' + code + ').'));
  err.statusCode = status || 502;
  err.code = code;
  return err;
}

async function callApi(apiKey, body) {
  let resp;
  try {
    resp = await fetch(ANTHROPIC_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01'
      },
      body: JSON.stringify(body)
    });
  } catch (e) {
    console.error('[extract] servizio di estrazione non raggiungibile:', e.message);
    throw clientError('NET', 503);
  }
  let data = null;
  try { data = await resp.json(); } catch { data = null; }
  return { resp, data };
}

export async function extractSds({ pdfBase64, filename }) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('[extract] chiave del servizio di estrazione mancante (variabile ANTHROPIC_API_KEY)');
    throw clientError('CFG', 503);
  }

  const body = {
    model: DEFAULT_MODEL,
    max_tokens: MAX_TOKENS,
    thinking: { type: 'between_tools' },
    output_config: { effort: EFFORT },
    messages: [{
      role: 'user',
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 } },
        { type: 'text', text: buildSdsPrompt(filename) }
      ]
    }]
  };

  let { resp, data } = await callApi(apiKey, body);
  // Se il servizio rifiuta i parametri di ragionamento/effort, riprova una volta senza.
  if (resp && resp.status === 400 && /thinking|output_config|effort/i.test(String(data?.error?.message || ''))) {
    console.error('[extract] parametri thinking/effort rifiutati, nuovo tentativo senza:', data?.error?.message);
    delete body.thinking; delete body.output_config;
    ({ resp, data } = await callApi(apiKey, body));
  }

  if (!resp.ok) {
    // Non propagare messaggi interni Anthropic tali e quali verso il client.
    // Logghiamo lato server e ritorniamo un errore generico.
    // Il dettaglio resta SOLO nei log di Railway; al cliente arriva un messaggio neutro con un codice.
    console.error('[extract] errore servizio:', resp.status, JSON.stringify(data?.error || data));
    const m = String(data?.error?.message || '').toLowerCase();
    let code = 'E' + resp.status;
    if (m.includes('credit') || m.includes('billing')) code = 'CRD';
    else if (resp.status === 401 || resp.status === 403) code = 'KEY';
    else if (resp.status === 404 || m.includes('model')) code = 'MOD';
    else if (resp.status === 413 || m.includes('too large') || m.includes('too long') || m.includes('maximum')) code = 'BIG';
    else if (resp.status === 429) code = 'RATE';
    else if (resp.status === 529 || resp.status >= 500) code = 'BUSY';
    throw clientError(code, code === 'BIG' ? 413 : (code === 'RATE' || code === 'BUSY' ? 503 : 502));
  }

  // Estrae il JSON pulito dalla risposta (stesso parsing del client originale)
  if (data?.stop_reason === 'refusal') {
    console.error('[extract] richiesta rifiutata dal servizio');
    throw clientError('REF', 422);
  }
  // Solo i blocchi di testo: eventuali blocchi di ragionamento vengono ignorati.
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text || '').join('');
  const clean = text.replace(/```json|```/g, '').trim();
  let arr;
  try {
    arr = JSON.parse(clean);
  } catch {
    const m = clean.match(/\[[\s\S]*\]/);
    let ok = false;
    if (m) { try { arr = JSON.parse(m[0]); ok = true; } catch {} }
    if (!ok) {
      console.error('[extract] risposta non interpretabile, stop_reason=', data?.stop_reason, 'len=', text.length);
      throw clientError(data?.stop_reason === 'max_tokens' ? 'LONG' : 'PARSE', 502);
    }
  }
  if (!Array.isArray(arr)) arr = [arr];
  return {
    products: arr,
    usage: data.usage || null,  // tokens usati, utile per metriche
    promptVersion: PROMPT_VERSION
  };
}
