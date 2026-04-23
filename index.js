const axios = require('axios');
const { wrapper } = require('axios-cookiejar-support');
const { CookieJar } = require('tough-cookie');
const cheerio = require('cheerio');
const express = require('express');
const cors = require('cors');

class Class404Scraper {
  constructor(rollNo, password, options = {}) {
    this.rollNo = rollNo;
    this.password = password;
    this.baseURL = options.baseURL || 'http://103.206.107.59/ecap';
    this.jar = new CookieJar();
    this.client = wrapper(
      axios.create({
        jar: this.jar,
        baseURL: this.baseURL,
        timeout: 30000,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': '*/*',
        },
      })
    );
  }

  async login() {
    console.log('[Auth] Syncing session...');
    const loginPage = await this.client.get('/default.aspx');
    const $ = cheerio.load(loginPage.data);

    const body = new URLSearchParams({
      '__VIEWSTATE': $('#__VIEWSTATE').val(),
      '__VIEWSTATEGENERATOR': $('#__VIEWSTATEGENERATOR').val() || '',
      '__EVENTVALIDATION': $('#__EVENTVALIDATION').val(),
      'txtId2': this.rollNo,
      'txtPwd2': this.password,
      'imgBtn2.x': '0',
      'imgBtn2.y': '0'
    });

    const loginRes = await this.client.post('/default.aspx', body.toString(), {
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
    });

    if (loginRes.data.includes('lblError')) throw new Error('Invalid Credentials');
    
    await this.client.get('/StudentMaster.aspx');
    await this.client.get('/Academics/StudentProfile.aspx');
    return true;
  }

  async scrape() {
    await this.login();
    
    const res = await this.client.get('/Academics/StudentProfile.aspx');
    const $profile = cheerio.load(res.data);
    let ajaxUrl = null;
    $profile('script').each((_, el) => {
      const src = $profile(el).attr('src');
      if (src && src.includes('StudentProfile,App_Web_')) {
        ajaxUrl = src.split('?')[0];
        return false;
      }
    });

    const finalUrl = `${this.baseURL}${ajaxUrl.startsWith('/') ? '' : '/'}${ajaxUrl}?_method=ShowStudentProfileNew&_session=rw`;
    console.log('[Data] Reaping academic records...');

    const ajaxRes = await this.client.post(finalUrl, `RollNo=${this.rollNo}\r\nisImageDisplay=false`, {
      headers: {
        'X-Ajaxpro-Method': 'ShowStudentProfileNew',
        'Referer': `${this.baseURL}/Academics/StudentProfile.aspx`,
      },
    });

    let raw = ajaxRes.data;
    let html = (typeof raw === 'object' && raw.value) ? raw.value : raw.replace(/^"|"$/g, '');

    html = html.replace(/\\"/g, '"')
               .replace(/\\r\\n/g, ' ')
               .replace(/\\\//g, '/')
               .replace(/\\u003c/g, '<')
               .replace(/\\u003e/g, '>');
    
    return this.parseEverything(html);
  }

  parseEverything(html) {
    const $ = cheerio.load(html);
    const data = { bio: {}, attendance: [], totalAttendance: {}, internalMarks: [] };

    // --- 1. BIO DATA ---
    const getBio = (label) => {
        const td = $('td').filter((_, el) => $(el).text().trim().replace(':', '').toUpperCase() === label.toUpperCase()).first();
        if (!td.length) return "N/A";
        let val = td.next('td').text().trim();
        if (val === ':' || val === '') val = td.next('td').next('td').text().trim();
        return val || "N/A";
    };

    data.bio = {
        name: getBio('Name'),
        roll_no: getBio('RollNo') || this.rollNo,
        course: getBio('Course'),
        branch: getBio('Branch'),
        semester: getBio('Semester'),
        father_name: getBio('Father Name'),
        mother_name: getBio('Mother Name'),
        mobile: getBio('Mobile.No'),
        email: getBio('Email'),
        aadhar: "[Aadhaar Redacted]", 
        caste: getBio('Caste'),
        admission_no: getBio('Admission.No')
    };

    // --- 2. ATTENDANCE & TOTAL ---
    let totalFound = false;
    $('tr').each((_, row) => {
        const tds = $(row).find('td');
        const rowText = $(row).text().toUpperCase();
        const firstCol = tds.eq(0).text().trim();

        if (/^\d+$/.test(firstCol) && firstCol.length <= 2 && tds.length >= 5) {
            data.attendance.push({
                subject: tds.eq(1).text().trim(),
                held: tds.eq(2).text().trim(),
                attended: tds.eq(3).text().trim(),
                percentage: tds.eq(4).text().trim()
            });
        }

        if (rowText.includes('TOTAL') && !rowText.includes('IST YEAR') && !rowText.includes('GRAND') && !rowText.includes('INTERNAL') && !totalFound) {
            const cells = tds.map((_, t) => $(t).text().trim()).get().filter(c => c !== '');
            if (cells.length >= 3) {
                data.totalAttendance = {
                    held: cells[cells.length - 3].replace(/[^\d.]/g, ''),
                    attended: cells[cells.length - 2].replace(/[^\d.]/g, ''),
                    percentage: cells[cells.length - 1].replace(/[^\d.]/g, '')
                };
                totalFound = true; 
            }
        }
    });

    // --- 3. INTERNAL MARKS (The Innermost Table Fix) ---
    // Find ALL tables that contain "MID1-S"
    const allMarksTables = $('table:contains("MID1-S")');
    
    // Filter down to ONLY the innermost tables (tables that do not contain other tables holding "MID1-S")
    const innermostMarksTables = allMarksTables.filter((_, t) => {
        return $(t).find('table:contains("MID1-S")').length === 0;
    });

    // The FIRST innermost table belongs to the Present Semester
    const marksTable = innermostMarksTables.first();
    
    if (marksTable.length) {
        const rows = marksTable.find('tr');
        const subjects = [];
        
        // Grab subjects from the very first row of this innermost table
        rows.first().find('td').each((idx, td) => {
            const txt = $(td).text().trim();
            if (idx > 0 && txt && txt.toUpperCase() !== 'TOTAL' && txt.toUpperCase() !== 'SUBJECT') {
                subjects.push({ name: txt, index: idx });
            }
        });

        subjects.forEach(subj => {
            const scores = {};
            // Start from row 1 (skipping the subject headers)
            rows.slice(1).each((_, row) => {
                const tds = $(row).find('td');
                const examName = tds.eq(0).text().trim();
                const score = tds.eq(subj.index).text().trim();
                
                if (examName && score && score !== '-' && score !== '') {
                    scores[examName] = score;
                }
            });
            if (Object.keys(scores).length > 0) {
                data.internalMarks.push({ subject: subj.name, scores });
            }
        });
    }

    return data;
  }
}

const app = express();
app.use(cors());
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: '404Class Engine Online' });
});

app.post('/api/profile', async (req, res) => {
  const { rollNo, password } = req.body;
  if (!rollNo || !password) {
    return res.status(400).json({ error: 'rollNo and password are required.' });
  }

  try {
    const scraper = new Class404Scraper(rollNo, password);
    const data = await scraper.scrape();
    return res.status(200).json(data);
  } catch (err) {
    const msg = err.message || '';
    if (msg.includes('Invalid Credentials')) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }
    if (msg.includes('timeout') || msg.includes('ETIMEDOUT')) {
      return res.status(504).json({ error: 'Portal request timed out. Please retry.' });
    }
    return res.status(500).json({ error: 'Scraping failed.', details: msg });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`[Server] 404Class API running on port ${PORT}`);
});