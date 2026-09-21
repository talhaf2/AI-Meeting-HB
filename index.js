require('dotenv').config();
const express = require('express');
const cors = require('cors');
const meetingRoutes = require('./src/routers/meetingRoutes');
const hubspotWebpageRoutes = require('./src/routers/hubspotWebpgaeRoutes');
const existingProjectRoutes = require('./src/routers/existingProjectRoutes');
const dispositioningRoutes = require('./src/routers/dispositioningRoutes');
const rfiRoutes = require('./src/routers/rfiRoutes');
const calendarStatusRoutes = require('./src/routers/calendarStatusRoutes');
const dashboardRoutes = require('./src/routers/dashboardRoutes');
const { startCalendarStatusMonitor } = require('./src/services/roundRobinCalendarMonitor');

const app = express();
const port = process.env.PORT || 3000;

app.use(cors());
// app.use(express.json());
// app.use(express.urlencoded({ extended: true })); // Parse URL-encoded bodies

// Increase JSON body size limit to 1MB (or more as needed)
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ limit: '1mb', extended: true }));

// API routes
app.use('/api', meetingRoutes);
app.use('/api/hubspot-webpage', hubspotWebpageRoutes);
app.use('/api/existing', existingProjectRoutes);
app.use('/api/dispositioning', dispositioningRoutes);
app.use('/api/rfi', rfiRoutes);
app.use('/api/calendar-status', calendarStatusRoutes);
app.use('/api/dashboard', dashboardRoutes);

app.listen(port, () => {
    console.log(`Server running at: ${port}`);
});

// Background: round-robin calendar disconnection monitor (HubSpot -> Slack)
startCalendarStatusMonitor();
