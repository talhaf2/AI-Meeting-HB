const express = require('express');
const router = express.Router();
const dashboardController = require('../controllers/dashboardController');

router.get('/', dashboardController.renderPage);
router.get('/funnel', dashboardController.getFunnelData);
router.get('/funnel/verify', dashboardController.getVerifiedFunnelData);

module.exports = router;
