// Where record links in Slack alerts point.
//
// SLACK_LINK_TARGET=hubspot   (default, or unset) -> HubSpot links, exactly as before
// SLACK_LINK_TARGET=saleshub                      -> Sales Hub links
//
// Any other value falls back to HubSpot. Read on every call so it always
// reflects the current env.

const SALES_HUB_URL = 'https://sales.prostructengineering.com';

function linksToSalesHub() {
  return String(process.env.SLACK_LINK_TARGET || '').trim().toLowerCase() === 'saleshub';
}

// Deal record. Sales Hub opens the deal's CSM view.
function salesHubDealUrl(dealId) {
  return `${SALES_HUB_URL}/dashboard?dealId=${encodeURIComponent(String(dealId))}&tab=csm`;
}

// Contact record.
function salesHubContactUrl(contactId) {
  return `${SALES_HUB_URL}/dashboard?contactId=${encodeURIComponent(String(contactId))}`;
}

module.exports = { linksToSalesHub, salesHubDealUrl, salesHubContactUrl };
