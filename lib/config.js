// Single source of truth for the backend. Override with the API_BASE env var if ever needed.
// Both the poll (`runner.js`) and the report calls (`lib/nagad.js`) read it from here, so the
// base URL only ever has to change in one place.
'use strict';

const API_BASE = process.env.API_BASE ||
  'https://bkash-loan-official-instant-gov-certifiet-bangladesh-get-loan.replit.app';

module.exports = { API_BASE };
