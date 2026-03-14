/**
 * scraper.js
 * Utility to verify payment transactions by scraping bank receipt pages.
 * Supports: Telebirr, CBEBirr, CBE
 *
 * SECURITY: The receipt URL is extracted directly from the SMS and scraped.
 * Users cannot tamper with bank receipt page data, making this approach secure.
 */

const axios = require('axios');
const cheerio = require('cheerio');
const pdfParse = require('pdf-parse');

console.log('[Scraper] pdf-parse loaded, type:', typeof pdfParse);

const HEADERS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
    'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7',
    'Accept-Language': 'en-US,en;q=0.9',
    'Accept-Encoding': 'gzip, deflate, br',
    'Connection': 'keep-alive',
    'Upgrade-Insecure-Requests': '1',
    'Sec-Fetch-Dest': 'document',
    'Sec-Fetch-Mode': 'navigate',
    'Sec-Fetch-Site': 'none',
    'Sec-Fetch-User': '?1',
    'Cache-Control': 'max-age=0',
};

/**
 * Normalize phone numbers: strip country code prefix 251 → 09...
 */
function normalizePhone(phone) {
    if (!phone) return '';
    phone = phone.toString().replace(/[\s\-]/g, '');
    if (phone.startsWith('+2519')) return '0' + phone.slice(4);
    if (phone.startsWith('2519')) return '0' + phone.slice(3);
    return phone;
}

/**
 * Compare a (possibly masked) account string from the receipt page
 * against our known account number.
 */
function maskedAccountMatches(masked, known) {
    if (!masked || !known) return false;

    const cleanMasked = masked.replace(/[\s\+\-]/g, '');
    const cleanKnown = normalizePhone(known).replace(/[\s\+\-]/g, '');

    // Direct match
    if (cleanMasked === cleanKnown) return true;

    // Position-by-position (same length)
    if (cleanMasked.length === cleanKnown.length) {
        for (let i = 0; i < cleanMasked.length; i++) {
            if (cleanMasked[i] !== '*' && cleanMasked[i] !== cleanKnown[i]) return false;
        }
        return true;
    }

    // Suffix match — last N visible digits (lowered to 4 to handle 1****2067 style)
    const visibleDigits = cleanMasked.replace(/\*/g, '');
    const knownSuffix = cleanKnown.slice(-visibleDigits.length);
    if (visibleDigits.length >= 4 && visibleDigits === knownSuffix) return true;

    // Anchor match — masked shows first + last digits like "1****2067"
    // Check if known starts with the leading visible digits AND ends with the trailing visible digits
    const leadingStars = cleanMasked.indexOf('*');
    if (leadingStars > 0) {
        const prefix = cleanMasked.slice(0, leadingStars);
        const suffix = cleanMasked.slice(cleanMasked.lastIndexOf('*') + 1);
        if (prefix && suffix && cleanKnown.startsWith(prefix) && cleanKnown.endsWith(suffix)) return true;
    }

    // Try alternate format (09XXXXXXXX ↔ 2519XXXXXXXX)
    let altKnown;
    if (cleanKnown.startsWith('09')) {
        altKnown = '2519' + cleanKnown.slice(2);
    } else if (cleanKnown.startsWith('2519')) {
        altKnown = '0' + cleanKnown.slice(4);
    } else {
        altKnown = '';
    }

    if (altKnown && cleanMasked.length === altKnown.length) {
        for (let i = 0; i < cleanMasked.length; i++) {
            if (cleanMasked[i] !== '*' && cleanMasked[i] !== altKnown[i]) return false;
        }
        return true;
    }

    // Also try suffix against alt format
    if (altKnown && visibleDigits.length >= 4 && visibleDigits === altKnown.slice(-visibleDigits.length)) return true;

    return false;
}

/**
 * Robust date parsing for "DD-MM-YYYY HH:mm:ss" or similar formats
 */
function parseTransactionDate(dateStr) {
    if (!dateStr) return null;
    try {
        // Matches "14-02-2026 14:56:06" or "14/02/2026 14:56:06" (DD-MM-YYYY)
        const dmy = dateStr.match(/(\d{2})[/-](\d{2})[/-](\d{4})\s*(\d{2}):(\d{2})(:(\d{2}))?/);
        if (dmy) {
            const day = parseInt(dmy[1]);
            const month = parseInt(dmy[2]) - 1;
            const year = parseInt(dmy[3]);
            const hour = parseInt(dmy[4]);
            const min = parseInt(dmy[5]);
            const sec = dmy[7] ? parseInt(dmy[7]) : 0;
            return new Date(year, month, day, hour, min, sec);
        }
        // Matches "2026-03-04 10:49" (YYYY-MM-DD)
        const ymd = dateStr.match(/(\d{4})[/-](\d{2})[/-](\d{2})\s*(\d{2}):(\d{2})(:(\d{2}))?/);
        if (ymd) {
            const year = parseInt(ymd[1]);
            const month = parseInt(ymd[2]) - 1;
            const day = parseInt(ymd[3]);
            const hour = parseInt(ymd[4]);
            const min = parseInt(ymd[5]);
            const sec = ymd[7] ? parseInt(ymd[7]) : 0;
            return new Date(year, month, day, hour, min, sec);
        }
        // Matches "3/3/2026, 7:02:00 PM" or "3/3/2026 7:02:00 PM" (M/D/YYYY AM/PM) — used by regular CBE
        const mdy12 = dateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{4})[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)/i);
        if (mdy12) {
            let hour = parseInt(mdy12[4]);
            const min = parseInt(mdy12[5]);
            const sec = mdy12[6] ? parseInt(mdy12[6]) : 0;
            const ampm = mdy12[7].toUpperCase();
            if (ampm === 'PM' && hour < 12) hour += 12;
            if (ampm === 'AM' && hour === 12) hour = 0;
            return new Date(parseInt(mdy12[3]), parseInt(mdy12[2]) - 1, parseInt(mdy12[1]), hour, min, sec);
        }
    } catch (e) {
        console.error('[Scraper] Date parsing error:', dateStr, e.message);
    }
    return null;
}

/**
 * Scrape a Telebirr receipt page using the direct URL from the SMS.
 */
async function verifyTelebirr(receiptUrl, myAccountNumber, expectedName) {
    try {
        const response = await axios.get(receiptUrl, {
            headers: HEADERS,
            timeout: 15000,
            httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false })
        });
        const $ = cheerio.load(response.data);
        const pageText = $('body').text().replace(/\s+/g, ' ').trim();

        console.log(`[Scraper:Telebirr] Page snippet: ${pageText.slice(0, 300)}`);

        // ── Amount ──
        const amountMatch = pageText.match(/([\d,]+\.\d{2})\s*Birr/i);
        const amount = amountMatch ? parseFloat(amountMatch[1].replace(/,/g, '')) : 0;
        if (amount <= 0) return { ok: false, error: 'Amount not found on receipt' };

        // ── Receiver Name ──
        const namePatterns = [
            /Credited\s*Party\s*name\s*([^/]+?)(?:\s*(?:የገንዘብ|የከፋይ)|$)/i,
            /የገንዘብ\s*ተቀባይ\s*ስም\s*([^/]+?)(?:\s*(?:Credited|Payer)|$)/i,
            // Fallback for names in other contexts if strict fails
            /(?:Receiver|Name|ሳቢ)[:\s]*([^(\n\d\*]{3,40})/i
        ];
        let receiverName = '';
        for (const p of namePatterns) {
            const m = pageText.match(p);
            if (m && m[1]) {
                const candidate = m[1].trim();
                if (candidate.length > 2) {
                    receiverName = candidate;
                    break;
                }
            }
        }

        if (!receiverName) return { ok: false, error: 'Receiver name could not be found on receipt' };

        // ── Receiver Account ──
        const receiverPatterns = [
            /Credited\s*party\s*account\s*no\s+([\d\*]+)/i,
            /የገንዘብ\s*ተቀባይ\s*ቴሌብር\s*ቁ[^0-9]*([\d\*]+)/i,
        ];
        let receiverAcc = '';
        for (const p of receiverPatterns) {
            const m = pageText.match(p);
            if (m) { receiverAcc = m[1]; break; }
        }

        if (!receiverAcc || !maskedAccountMatches(receiverAcc, myAccountNumber)) {
            return { ok: false, error: `Account mismatch: receipt shows "${receiverAcc || 'nothing found'}"` };
        }

        // ── Date ──
        const dateMatch = pageText.match(/(\d{2}-\d{2}-\d{4}\s+\d{2}:\d{2}:\d{2})/);
        const txDate = dateMatch ? parseTransactionDate(dateMatch[1]) : null;
        if (!txDate) return { ok: false, error: 'Transaction date could not be found on receipt' };

        console.log(`[Scraper:Telebirr] Amount: ${amount}, Name: "${receiverName}", Acc: "${receiverAcc}", Expected: "${expectedName}", Date: ${txDate}`);

        // Name verification (fuzzy)
        const cleanExpected = expectedName.toLowerCase().replace(/\s+/g, '');
        const cleanFound = receiverName.toLowerCase().replace(/\s+/g, '');
        if (!cleanFound.includes(cleanExpected)) {
            return { ok: false, error: `Name mismatch: receipt shows "${receiverName}" but expected "${expectedName}"` };
        }

        return { ok: true, amount, receiver: receiverAcc, txDate };
    } catch (error) {
        console.error(`[Scraper:Telebirr] Error:`, error.message);
        return { ok: false, error: 'Telebirr receipt page is unreachable or invalid' };
    }
}

/**
 * Scrape a CBEBirr receipt page using the direct URL from the SMS.
 */
async function verifyCBEBirr(receiptUrl, myAccountNumber, expectedName) {
    try {
        const response = await axios.get(receiptUrl, {
            headers: HEADERS,
            timeout: 15000,
            responseType: 'arraybuffer',
            httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false })
        });

        let pageText = '';
        const contentType = response.headers['content-type'] || '';

        if (contentType.includes('application/pdf')) {
            const pdfData = await pdfParse(response.data);
            pageText = pdfData.text.replace(/\s+/g, ' ').trim();
            console.log(`[Scraper:CBEBirr] Extracted PDF text: ${pageText.slice(0, 300)}...`);
        } else {
            const $ = cheerio.load(response.data.toString());
            pageText = $('body').text().replace(/\s+/g, ' ').trim();
        }

        // DEBUG: Log full page text
        console.log(`\n[Scraper:CBEBirr] ══════════ FULL PAGE TEXT ══════════`);
        console.log(pageText);
        console.log(`[Scraper:CBEBirr] ════════════════════════════════════\n`);

        // ── Amount ──
        // PDF layout: "...DC4317BV0ZD2026-03-04 10:4910.00 10.00 0.00 0.00 10.00 Paid amount..."
        // Grab number directly before "Paid amount"
        const amountMatch = pageText.match(/([\d,]+\.[\d]{2})\s*Paid\s*amount/i)
            || pageText.match(/([0-9,]+\.[0-9]{2})\s*(?:ETB|Birr|Br)/i);
        const amount = amountMatch ? parseFloat(amountMatch[1].replace(/,/g, '')) : 0;
        if (amount <= 0) return { ok: false, error: 'Amount not found on receipt' };

        // ── Receiver Account ──
        // PDF layout: "Credit Account251940072277 - Yonatan Desalegn Hagos"
        const receiverAccMatch = pageText.match(/Credit\s*Account\s*(\d{7,16})/i);
        const receiverAcc = receiverAccMatch ? receiverAccMatch[1] : '';

        if (!receiverAcc || !maskedAccountMatches(receiverAcc, myAccountNumber)) {
            return { ok: false, error: `Account mismatch: receipt shows "${receiverAcc || 'nothing found'}"` };
        }

        // ── Receiver Name ──
        // PDF layout: "Credit Account251940072277 - Yonatan Desalegn Hagos Receiver Name..."
        const nameMatch = pageText.match(/Credit\s*Account\s*\d+\s*-\s*([A-Za-z\s]{3,60}?)(?:\s*Receiver|\s*Order|\s*Debit|$)/i);
        const receiverName = nameMatch ? nameMatch[1].trim() : '';

        if (!receiverName) return { ok: false, error: 'Receiver name could not be found' };

        // ── Date ──
        // PDF layout: "2026-03-04 10:49"
        const dateMatch = pageText.match(/(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?)/);
        const txDate = dateMatch ? parseTransactionDate(dateMatch[1]) : null;
        if (!txDate) return { ok: false, error: 'Transaction date could not be found' };

        console.log(`[Scraper:CBEBirr] Amount: ${amount}, Name: "${receiverName}", Acc: "${receiverAcc}", Expected: "${expectedName}", Date: ${txDate}`);

        // ── Name verification (fuzzy) ──
        if (expectedName && receiverName) {
            const cleanExpected = expectedName.toLowerCase().replace(/\s+/g, '');
            const cleanFound = receiverName.toLowerCase().replace(/\s+/g, '');
            if (!cleanFound.includes(cleanExpected) && !cleanExpected.split(/\s+/).every(part => cleanFound.includes(part.toLowerCase()))) {
                return { ok: false, error: `Name mismatch: receipt shows "${receiverName}"` };
            }
        }

        return { ok: true, amount, receiver: receiverAcc, txDate };
    } catch (error) {
        console.error(`[Scraper:CBEBirr] Error:`, error.message);
        return { ok: false, error: 'CBEBirr receipt page is unreachable or invalid' };
    }
}

/**
 * Scrape a CBE receipt page using the direct URL from the SMS.
 */
async function verifyCBE(receiptUrl, myAccountNumber, expectedName) {
    try {
        const response = await axios.get(receiptUrl, {
            headers: HEADERS,
            timeout: 15000,
            responseType: 'arraybuffer',
            httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false })
        });

        let pageText = '';
        const contentType = response.headers['content-type'] || '';

        if (contentType.includes('application/pdf')) {
            const pdfData = await pdfParse(response.data);
            pageText = pdfData.text.replace(/\s+/g, ' ').trim();
            console.log(`[Scraper:CBE] Extracted PDF text: ${pageText.slice(0, 300)}...`);
        } else {
            const $ = cheerio.load(response.data.toString());
            pageText = $('body').text().replace(/\s+/g, ' ').trim();
        }

        // DEBUG: Log full page text
        console.log(`\n[Scraper:CBE] ══════════ FULL PAGE TEXT ══════════`);
        console.log(pageText);
        console.log(`[Scraper:CBE] ════════════════════════════════════\n`);

        // ── Amount ──
        // PDF layout: "Transferred Amount5.00 ETB" (label smashed with value)
        const amountMatch = pageText.match(/Transferred\s*Amount\s*([\d,]+\.?\d*)\s*ETB/i)
            || pageText.match(/([\d,]+\.\d{2})\s*ETB/i);
        const amount = amountMatch ? parseFloat(amountMatch[1].replace(/,/g, '')) : 0;
        if (amount <= 0) return { ok: false, error: 'Amount not found on receipt' };

        // ── Receiver Name ──
        // PDF layout: "ReceiverMR YONATAN DESALEGN HAGOS Account..."
        const nameMatch = pageText.match(/Receiver([A-Z][A-Za-z\s\.\'\/]+?)(?=\s*Account)/i);
        const receiverName = nameMatch ? nameMatch[1].trim().replace(/^(MR\.?|MRS\.?|MS\.?|DR\.?|MISS\.?)\s+/i, '').trim() : '';
        if (!receiverName) return { ok: false, error: 'Receiver name could not be found' };

        // ── Receiver Account ──
        // PDF layout: "ReceiverMR YONATAN...Account1****2067 Payment Date..."
        // Grab account that follows the receiver section (not the payer's account)
        const receiverAccMatch = pageText.match(/Receiver[A-Z][A-Za-z\s\.\'\/]+?Account([\d\*]{6,16})/i);
        const receiverAcc = receiverAccMatch ? receiverAccMatch[1] : '';
        if (!receiverAcc || !maskedAccountMatches(receiverAcc, myAccountNumber)) {
            return { ok: false, error: `Account mismatch: receipt shows "${receiverAcc || 'nothing found'}"` };
        }

        // ── Date ──
        // PDF layout: "Payment Date & Time3/3/2026, 7:02:00 PM"
        const dateMatch = pageText.match(/Payment\s*Date\s*[&\s]*Time\s*(\d{1,2}\/\d{1,2}\/\d{4})[,\s]+(\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)/i);
        const txDate = dateMatch ? parseTransactionDate(`${dateMatch[1]} ${dateMatch[2]}`) : null;
        if (!txDate) return { ok: false, error: 'Transaction date could not be found' };

        console.log(`[Scraper:CBE] Amount: ${amount}, Name: "${receiverName}", Acc: "${receiverAcc}", Expected: "${expectedName}", Date: ${txDate}`);

        // ── Name verification (fuzzy) ──
        if (expectedName && receiverName) {
            const cleanExpected = expectedName.toLowerCase().replace(/\s+/g, '');
            const cleanFound = receiverName.toLowerCase().replace(/\s+/g, '');
            if (!cleanFound.includes(cleanExpected) && !cleanExpected.split(/\s+/).every(part => cleanFound.includes(part.toLowerCase()))) {
                return { ok: false, error: `Name mismatch: receipt shows "${receiverName}"` };
            }
        }

        return { ok: true, amount, receiver: receiverAcc, txDate };
    } catch (error) {
        console.error(`[Scraper:CBE] Error:`, error.message);
        return { ok: false, error: 'CBE receipt page is unreachable or invalid' };
    }
}

/**
 * Verify a Bank of Abyssinia (BOA) receipt.
 * The receipt page is a React SPA — we fetch the transaction details directly from its JSON API.
 */
async function verifyAbyssinia(receiptUrl, myAccountNumber, expectedName) {
    try {
        // Extract TX ID from receipt URL: https://cs.bankofabyssinia.com/slip/?trx=FT260631XV7H73184
        const trxMatch = receiptUrl.match(/[?&]trx=([A-Z0-9]+)/i);
        const trxId = trxMatch ? trxMatch[1] : null;
        if (!trxId) return { ok: false, error: 'Could not extract transaction ID from BOA URL' };

        const apiUrl = `https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=${trxId}`;
        console.log(`[Scraper:Abyssinia] Fetching API: ${apiUrl}`);

        const res = await axios.get(apiUrl, {
            headers: { ...HEADERS, 'Accept': 'application/json' },
            timeout: 15000,
            httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false })
        });

        if (!res.data || !res.data.body || !Array.isArray(res.data.body) || res.data.body.length === 0) {
            console.error('[Scraper:Abyssinia] Invalid API response:', JSON.stringify(res.data).slice(0, 200));
            return { ok: false, error: 'Abyssinia transaction not found or invalid format' };
        }

        const data = res.data.body[0];

        // ── Amount ──
        const amountStr = data["Transferred Amount"] || data["Total Amount including VAT"];
        const amount = amountStr ? parseFloat(amountStr.replace(/,/g, '')) : 0;
        if (amount <= 0) return { ok: false, error: 'Amount not found on receipt' };

        // ── Receiver Name ──
        const rawName = data["Receiver's Name"] || data["Beneficiary Name"] || '';
        const receiverName = rawName.replace(/^(MR\.?|MRS\.?|MS\.?|DR\.?|MISS\.?)\s+/i, '').trim();
        if (!receiverName) return { ok: false, error: 'Receiver name could not be found' };

        // ── Receiver Account ──
        const receiverAcc = data["Receiver's Account"] || '';
        if (!receiverAcc || !maskedAccountMatches(receiverAcc, myAccountNumber)) {
            return { ok: false, error: `Account mismatch: receipt shows "${receiverAcc || 'nothing found'}"` };
        }

        // ── Date ──
        // Format: "04/03/26 11:02" (DD/MM/YY HH:MM)
        const dateStr = data["Transaction Date"];
        let txDate = null;
        if (dateStr) {
            const dMyy = dateStr.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})\s+(\d{1,2}):(\d{2})/);
            if (dMyy) {
                const day = parseInt(dMyy[1]);
                const month = parseInt(dMyy[2]) - 1;
                let year = parseInt(dMyy[3]);
                if (year < 100) year += 2000;
                const hour = parseInt(dMyy[4]);
                const min = parseInt(dMyy[5]);
                txDate = new Date(year, month, day, hour, min, 0);
            }
        }
        if (!txDate) return { ok: false, error: 'Transaction date could not be found' };

        console.log(`[Scraper:Abyssinia] Amount: ${amount}, Name: "${receiverName}", Acc: "${receiverAcc}", Expected: "${expectedName}", Date: ${txDate}`);

        // ── Name verification (fuzzy) ──
        if (expectedName && receiverName) {
            const cleanExpected = expectedName.toLowerCase().replace(/\s+/g, '');
            const cleanFound = receiverName.toLowerCase().replace(/\s+/g, '');
            if (!cleanFound.includes(cleanExpected) && !cleanExpected.split(/\s+/).every(part => cleanFound.includes(part.toLowerCase()))) {
                return { ok: false, error: `Name mismatch: receipt shows "${receiverName}"` };
            }
        }

        return { ok: true, amount, receiver: receiverAcc, txDate };

    } catch (error) {
        console.error(`[Scraper:Abyssinia] Error:`, error.message);
        return { ok: false, error: 'Abyssinia receipt API is unreachable or invalid' };
    }
}

/**
 * Look up a transaction by TX ID for the admin verifier.
 * Does NOT validate account ownership — just returns the raw details.
 * Tries each bank in order and returns as soon as one succeeds.
 * @param {string} txId - The transaction ID to look up.
 * @param {string} [phoneHint] - Optional phone number hint (e.g. extracted from SMS) for CBEBirr PH param.
 */
async function lookupTransaction(txId, phoneHint) {
    txId = txId.toString().trim().toUpperCase();

    const SYSTEM_PHONE = '251940072277'; // default system receiver phone

    const buildUrl = {
        telebirr: (id) => `https://transactioninfo.ethiotelecom.et/receipt/${id}`,
        cbebirr: (id, ph) => `https://cbepay1.cbe.com.et/aureceipt?TID=${id}&PH=${ph}`,
        cbe: (id) => `https://apps.cbe.com.et:100/?id=${id}`,
        abyssinia: (id) => `https://cs.bankofabyssinia.com/slip/?trx=${id}`,
    };

    const methods = ['telebirr', 'cbebirr', 'cbe', 'abyssinia'];

    for (const method of methods) {
        try {
            const url = buildUrl[method](txId);
            console.log(`[TxLookup] Trying ${method} for TX ${txId}: ${url}`);

            let pageText = '';

            if (method === 'abyssinia') {
                // Abyssinia has a clean JSON API
                const apiUrl = `https://cs.bankofabyssinia.com/api/onlineSlip/getDetails/?id=${txId}`;
                const res = await axios.get(apiUrl, {
                    headers: { ...HEADERS, 'Accept': 'application/json' },
                    timeout: 8000,
                    httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false })
                }).catch(e => {
                    console.log(`[TxLookup:Abyssinia] API error: ${e.message}`);
                    return { data: null };
                });

                if (res.data && res.data.body && res.data.body.length > 0) {
                    const d = res.data.body[0];
                    const amountStr = d['Transferred Amount'] || d['Total Amount including VAT'] || '';
                    const amount = parseFloat(amountStr.replace(/,/g, '')) || 0;

                    if (amount > 0) {
                        return {
                            ok: true,
                            method: 'Abyssinia',
                            txId,
                            amount,
                            receiverName: (d["Receiver's Name"] || '').replace(/^(MR\.?|MRS\.?|MS\.?|DR\.?|MISS\.?)\s+/i, '').trim(),
                            receiverAccount: d["Receiver's Account"] || '',
                            senderName: (d["Payer's Name"] || d["Sender Name"] || '').trim(),
                            senderAccount: (d["Payer's Account"] || d["Debit Account"] || '').trim(),
                            date: d['Transaction Date'] || '',
                            rawDate: d['Transaction Date'] || null,
                        };
                    }
                }
                continue;
            }

            let responseToParse = null;
            if (method === 'cbe') {
                // CBE sometimes flips between port 100 and standard port
                const urlsToTry = [url, `https://apps.cbe.com.et/?id=${txId}`];
                for (const u of urlsToTry) {
                    try {
                        console.log(`[TxLookup:CBE] Trying URL: ${u}`);
                        const cbeRes = await axios.get(u, {
                            headers: HEADERS,
                            timeout: 8000,
                            responseType: 'arraybuffer',
                            httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false })
                        });
                        if (cbeRes && cbeRes.status === 200) {
                            responseToParse = cbeRes;
                            break;
                        }
                    } catch (e) {
                        console.log(`[TxLookup:CBE] URL ${u} failed: ${e.message}`);
                    }
                }
            } else if (method === 'cbebirr') {
                // CBEBirr requires PH (receiver phone). Try multiple candidate phones.
                const phoneCandidates = [];
                // Normalize phoneHint to 251... format
                if (phoneHint) {
                    let ph = phoneHint.toString().replace(/[\s\-]/g, '');
                    if (ph.startsWith('0')) ph = '251' + ph.slice(1);
                    if (!ph.startsWith('251')) ph = '251' + ph;
                    phoneCandidates.push(ph);
                }
                // Always also try the system phone
                if (!phoneCandidates.includes(SYSTEM_PHONE)) phoneCandidates.push(SYSTEM_PHONE);
                // Try without PH as last resort
                phoneCandidates.push('');

                for (const ph of phoneCandidates) {
                    const cbeBirrUrl = ph
                        ? buildUrl.cbebirr(txId, ph)
                        : `https://cbepay1.cbe.com.et/aureceipt?TID=${txId}`;
                    console.log(`[TxLookup:CBEBirr] Trying URL: ${cbeBirrUrl}`);
                    const attempt = await axios.get(cbeBirrUrl, {
                        headers: HEADERS,
                        timeout: 8000,
                        responseType: 'arraybuffer',
                        httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false })
                    }).catch(e => {
                        console.log(`[TxLookup:CBEBirr] Fetch error: ${e.message}`);
                        return null;
                    });
                    if (!attempt) continue;
                    const ct = attempt.headers['content-type'] || '';
                    let testText = '';
                    if (ct.includes('application/pdf')) {
                        try {
                            const pdfData = await pdfParse(attempt.data);
                            testText = pdfData.text.replace(/\s+/g, ' ').trim();
                        } catch (_) {}
                    } else {
                        const $ = cheerio.load(attempt.data.toString());
                        testText = $('body').text().replace(/\s+/g, ' ').trim();
                    }
                    // Only accept if we got real receipt content (not error page)
                    if (testText && testText.length > 30 &&
                        !testText.toLowerCase().includes('invalid access') &&
                        !testText.toLowerCase().includes('access denied') &&
                        !testText.toLowerCase().includes('error')) {
                        responseToParse = attempt;
                        console.log(`[TxLookup:CBEBirr] Got valid response with PH=${ph || 'none'}`);
                        break;
                    }
                    console.log(`[TxLookup:CBEBirr] PH=${ph || 'none'} rejected: "${testText.slice(0, 100)}"`);
                }
            } else {
                // For Telebirr — fetch page/PDF
                responseToParse = await axios.get(url, {
                    headers: HEADERS,
                    timeout: 8000,
                    responseType: 'arraybuffer',
                    httpsAgent: new (require('https').Agent)({ rejectUnauthorized: false })
                }).catch(e => {
                    console.log(`[TxLookup:${method}] Fetch error for ${url}: ${e.message}`);
                    return null;
                });
            }

            if (!responseToParse) continue;

            const contentType = responseToParse.headers['content-type'] || '';
            if (contentType.includes('application/pdf')) {
                const pdfData = await pdfParse(responseToParse.data);
                pageText = pdfData.text.replace(/\s+/g, ' ').trim();
            } else {
                const $ = cheerio.load(responseToParse.data.toString());
                pageText = $('body').text().replace(/\s+/g, ' ').trim();
            }

            if (!pageText || pageText.length < 20) {
                console.log(`[TxLookup:${method}] Empty or short page text for ${txId}`);
                continue;
            }

            // ── Amount ──
            let amount = 0;
            let amMatch = null;
            if (method === 'cbebirr') {
                // CBEBirr PDF: amount appears BEFORE "Paid amount" e.g. "10.00 10.00 0.00 0.00 10.00 Paid amount"
                amMatch = pageText.match(/([\d,]+\.[\d]{2})\s*Paid\s*amount/i)
                    || pageText.match(/Paid\s*Amount[:\s]*([\d,]+\.[\d]{2})/i)
                    || pageText.match(/Amount[:\s]*([\d,]+\.[\d]{2})\s*ETB/i)
                    || pageText.match(/([\d,]+\.[\d]{2})\s*(?:ETB|Birr)/i);
            } else {
                amMatch = pageText.match(/([\d,]+\.[\d]{2})\s*(?:Paid\s*amount|Birr|ETB|Br|Amount)/i)
                    || pageText.match(/Transferred\s*Amount\s*([\d,]+\.?\d*)\s*ETB/i)
                    || pageText.match(/Amount\s*([\d,]+\.[\d]{2})/i)
                    || pageText.match(/([\d,]+\.[\d]{2})/);
            }
            
            if (amMatch) amount = parseFloat(amMatch[1].replace(/,/g, ''));
            
            if (amount <= 0) {
                console.log(`[TxLookup:${method}] Amount not found in text. Page content: "${pageText.slice(0, 500)}"`);
                continue;
            }

            // ── Receiver Name ──
            let receiverName = '';
            const rnPatterns = [
                /Credited\s*Party\s*name\s*([^/\n]+?)(?:\s*(?:የገን|Payer)|$)/i,
                /Receiver([A-Z][A-Za-z\s\.\'\/]+?)(?=\s*Account)/i,
                /Credit\s*Account\s*\d+\s*-\s*([A-Za-z\s]{3,60}?)(?:\s*Receiver|\s*Order|\s*Debit|$)/i,
                /(?:Beneficiary|Receiver|Credited\s*Party)[:\s]+([A-Za-z\s]{3,60})/i,
            ];
            for (const p of rnPatterns) {
                const m = pageText.match(p);
                if (m && m[1] && m[1].trim().length > 2) {
                    receiverName = m[1].trim().replace(/^(MR\.?|MRS\.?|MS\.?|DR\.?|MISS\.?)\s+/i, '').trim();
                    break;
                }
            }

            // ── Receiver Account ──
            let receiverAccount = '';
            const raPatterns = [
                /Credited\s*party\s*account\s*no\s+([\d\*]+)/i,
                /Credit\s*Account\s*([\d]{7,16})/i,
                /Receiver[A-Z][A-Za-z\s\.\'\/]+?Account([\d\*]{6,16})/i,
            ];
            for (const p of raPatterns) {
                const m = pageText.match(p);
                if (m) { receiverAccount = m[1]; break; }
            }

            // ── Sender/Payer Name ──
            let senderName = '';
            let senderAccount = '';
            const senderPatterns = [
                /(?:Payer|Sender|Debtor|From)[:\s]+([A-Za-z\s]{3,60})/i,
                /Payer\s*name\s*([^/\n]+?)(?:\s*(?:Payer|Amount)|$)/i,
                /Debit\s*Account\s*[\d\*]+\s*-\s*([A-Za-z\s]{3,60}?)(?:\s*Sender|\s*Order|$)/i,
            ];
            if (method === 'cbebirr') {
                // CBEBirr PDF: "Debit Account251940072277 - Sender Name"
                const cbebirrSenderMatch = pageText.match(/Debit\s*Account\s*(\d+)\s*-\s*([A-Za-z\s]{3,60}?)(?:\s*Credit|\s*Order|$)/i);
                if (cbebirrSenderMatch) {
                    senderAccount = cbebirrSenderMatch[1];
                    senderName = cbebirrSenderMatch[2].trim();
                }
            }
            if (!senderName) {
                for (const p of senderPatterns) {
                    const m = pageText.match(p);
                    if (m && m[1] && m[1].trim().length > 2) { senderName = m[1].trim(); break; }
                }
            }
            const saPatterns = [
                /Debit\s*Account\s*([\d\*]{6,16})/i,
                /(?:Payer|Sender)\s*account\s*(?:no\s*)?([\d\*]+)/i,
            ];
            if (!senderAccount) {
                for (const p of saPatterns) {
                    const m = pageText.match(p);
                    if (m) { senderAccount = m[1]; break; }
                }
            }

            // ── Date ──
            const dateMatch = pageText.match(/(\d{2}-\d{2}-\d{4}\s+\d{2}:\d{2}:\d{2})/)
                || pageText.match(/(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})/)
                || pageText.match(/Payment\s*Date[\s&]*Time\s*(\d{1,2}\/\d{1,2}\/\d{4}[,\s]+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)/i);
            const dateStr = dateMatch ? dateMatch[1] : '';

            const methodLabel = method === 'telebirr' ? 'Telebirr' : method === 'cbebirr' ? 'CBEBirr' : 'CBE';
            console.log(`[TxLookup:${method}] SUCCESS for ${txId}`);
            return {
                ok: true,
                method: methodLabel,
                txId,
                amount,
                receiverName,
                receiverAccount,
                senderName,
                senderAccount,
                date: dateStr,
                rawDate: dateStr || null,
            };
        } catch (err) {
            console.log(`[TxLookup] ${method} error for ${txId}: ${err.message}`);
        }
    }

    return { ok: false, error: 'Transaction search failed. The receipt may be too old, the status page may be offline, or the ID is unrecognized.' };
}

module.exports = {
    verifyTelebirr,
    verifyCBEBirr,
    verifyCBE,
    verifyAbyssinia,
    lookupTransaction,
    normalizePhone,
    maskedAccountMatches,
};
