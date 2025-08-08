require('dotenv').config();
const express = require('express');
const bodyParser = require('body-parser');
const { google } = require('googleapis');
const twilio = require('twilio');

const app = express();
app.use(bodyParser.json());

const twClient = twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);

// Global variable to hold the latest message to speak
let latestTwimlMessage = 'Hello, this is the default message.';


app.use(bodyParser.urlencoded({ extended: false }));
app.use(bodyParser.json());



// Google Sheets setup
const auth = new google.auth.JWT({
  email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
  key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n'),
  scopes: ['https://www.googleapis.com/auth/spreadsheets']
});
const sheets = google.sheets({ version: 'v4', auth });
app.post('/twiml', (req, res) => {
  console.log('✅ Twilio called /twiml. Message to say:', latestTwimlMessage);

  const twiml = new twilio.twiml.VoiceResponse();
  twiml.say({ voice: 'alice', language: 'en-US' }, latestTwimlMessage || 'Sorry, something went wrong.');
  twiml.hangup();

  const xmlResponse = twiml.toString();
  console.log('📤 Sending TwiML:', xmlResponse);

  res.set('Content-Type', 'text/xml');
  res.send(xmlResponse);
});




// Book appointment route
app.post('/book-appointment', async (req, res) => {
  const { patientName, doctorName, time } = req.body;

  if (!patientName || !doctorName || !time) {
    return res.status(400).send({ error: 'Missing fields' });
  }

  try {
    // Step 1: Check if appointment already exists
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SHEET_ID,
      range: 'Sheet1!A:D',
    });

    const rows = response.data.values || [];
    const appointmentExists = rows.some(row => row[1] === patientName);

    // Step 2: Handle appointment logic
    if (appointmentExists) {
      latestTwimlMessage = 'Your appointment is already stored.';
      
      // ✅ Don't make a call — just respond
      return res.send({ status: latestTwimlMessage });
    }

    // Step 3: Store appointment
    await sheets.spreadsheets.values.append({
      spreadsheetId: process.env.GOOGLE_SHEET_ID,
      range: 'Sheet1!A:D',
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [[new Date().toISOString(), patientName, doctorName, time]],
      },
    });

    // Step 4: Set TwiML message
    latestTwimlMessage = 'Your appointment has been submitted successfully.';

    // Step 5: Wait a moment to ensure message is set
    await new Promise(resolve => setTimeout(resolve, 1000));

    // Step 6: Trigger Twilio call
    await twClient.calls.create({
      url: `${process.env.NGROK_URL}/twiml`, // Make sure your env URL starts with https://
      to: process.env.HOSPITAL_PHONE_NUMBER,
      from: process.env.TWILIO_PHONE_NUMBER
    });

    // Step 7: Respond to client
    return res.send({ status: latestTwimlMessage });

  } catch (err) {
    console.error('❌ Error in /book-appointment:', err);
    return res.status(500).send({ error: 'Something went wrong.' });
  }
});

app.post('/add-appointment', async (req, res) => {
  try {
    await twClient.calls.create({
      url: `${process.env.NGROK_URL}/gather-patient-name`, // 👈 First gather starts here
      to: process.env.HOSPITAL_PHONE_NUMBER,
      from: process.env.TWILIO_PHONE_NUMBER
    });

    res.send({ message: 'Call initiated to gather appointment details.' });
  } catch (err) {
    console.error('❌ Error starting call:', err);
    res.status(500).send({ error: 'Failed to initiate call.' });
  }
});

app.post('/gather-patient-name', (req, res) => {
  const twiml = new twilio.twiml.VoiceResponse();
  
  const gather = twiml.gather({
    input: 'speech',
    action: '/gather-doctor-name',
    method: 'POST'
  });

  gather.say('Please say the patient name after the beep.');

  res.type('text/xml');
  res.send(twiml.toString());
});

app.post('/gather-doctor-name', (req, res) => {
  const patientName = req.body.SpeechResult || 'Unknown';

  const twiml = new twilio.twiml.VoiceResponse();
  const gather = twiml.gather({
    input: 'speech',
    action: `/gather-time?patientName=${encodeURIComponent(patientName)}`,
    method: 'POST'
  });

  gather.say('Please say the doctor name.');

  res.type('text/xml');
  res.send(twiml.toString());
});

app.post('/gather-time', (req, res) => {
  const doctorName = req.body.SpeechResult || 'Unknown';
  const patientName = req.query.patientName;

  const twiml = new twilio.twiml.VoiceResponse();
  const gather = twiml.gather({
    input: 'speech',
    action: `/confirm-and-save?patientName=${encodeURIComponent(patientName)}&doctorName=${encodeURIComponent(doctorName)}`,
    method: 'POST'
  });

  gather.say('Please say the time of the appointment.');

  res.type('text/xml');
  res.send(twiml.toString());
});

app.post('/confirm-and-save', async (req, res) => {
  const time = req.body.SpeechResult || 'Unknown';
  const { patientName, doctorName } = req.query;

  // ✅ Save to Google Sheets
  try {
    await sheets.spreadsheets.values.append({
      spreadsheetId: process.env.GOOGLE_SHEET_ID,
      range: 'Sheet1!A:D',
      valueInputOption: 'USER_ENTERED',
      requestBody: {
        values: [[new Date().toISOString(), patientName, doctorName, time]],
      },
    });

    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say('Thank you. The appointment has been saved successfully.');
    twiml.hangup();

    res.type('text/xml');
    res.send(twiml.toString());
  } catch (err) {
    console.error('❌ Error saving to Google Sheet:', err);
    const twiml = new twilio.twiml.VoiceResponse();
    twiml.say('Sorry, something went wrong while saving your appointment.');
    twiml.hangup();

    res.type('text/xml');
    res.send(twiml.toString());
  }
});


// Delete appointment by patient name
app.post('/delete-appointment', async (req, res) => {
  const { patientName } = req.body;

  if (!patientName) {
    return res.status(400).send({ error: 'Missing patientName' });
  }

  try {
    // Fetch rows from the sheet
    const response = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.GOOGLE_SHEET_ID,
      range: 'Sheet1!A:D',
    });

    const rows = response.data.values || [];
    const index = rows.findIndex(row => row[1] === patientName); // Check column B (patientName)

    if (index === -1) {
      latestTwimlMessage = 'No appointment found with this name.';
    } else {
      // Delete the row (0-based index, assume first row is header)
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId: process.env.GOOGLE_SHEET_ID,
        requestBody: {
          requests: [
            {
              deleteDimension: {
                range: {
                  sheetId: 0, // 🔁 Make sure your sheet tab has gid=0, else change this
                  dimension: 'ROWS',
                  startIndex: index,     // delete the exact row
                  endIndex: index + 1
                }
              }
            }
          ]
        }
      });

      latestTwimlMessage = 'Patient is deleted successfully.';
    }

    // Make the call with the dynamic voice message
    await twClient.calls.create({
      url: `https://${process.env.NGROK_URL}/twiml`,
      to: process.env.HOSPITAL_PHONE_NUMBER,
      from: process.env.TWILIO_PHONE_NUMBER
    });

    return res.send({ status: latestTwimlMessage });
  } catch (err) {
    console.error(err);
    return res.status(500).send({ error: 'Something went wrong.' });
  }
});

// Start the server
app.listen(process.env.PORT, () => {
  console.log(`✅ Server running on port ${process.env.PORT}`);
});
