// Help bot on the customer portal (portal.html). The portal starts it with
// its own state: the signed-in customer, a getter for the portal's ticket
// list (the portal replaces that list on every refresh) and its
// showTicketDetails.
import { API_BASE, escapeHtml } from '../shared/config.js';
import { authHeaders } from '../shared/session.js';
import { slaAlert, fmtSlaRelative } from '../shared/tickets.js';

// ---- Help bot (portal.html) ----
// A scripted assistant with no AI service behind it: it matches what the
// customer types against the rules below and answers from the tickets
// the portal already holds (getTickets()). Its only request is the SLA target
// table. Anything it can't handle is pointed at a ticket or the agent
// chat. To teach it something, edit the "Rules" lists.
export function startHelpBot(portalUser, getTickets, showTicketDetails) {
  if (!portalUser || !portalUser.id) return;

  // The portal's ticket detail card; showOnPage() scrolls to it.
  var dash = document.getElementById('dash');

  var TICKET_ID_RE = /\bTKT-\d{4}-\d{6}\b/i;
  var STATUS_HELP = {
    'Created': "We've received it and it's waiting to be assigned to an agent.",
    'Assigned': 'An agent has it and will pick it up shortly.',
    'In Progress': 'An agent is working on it now.',
    'Waiting': "The agent is waiting on a reply from you. Check the ticket's messages. The fix-time clock is paused until you answer.",
    'Escalated': "It's been passed to a specialist team.",
    'Resolved': 'The agent thinks it is fixed. Please confirm the fix, or reopen it if the problem is still there.',
    'Reopened': "You reopened it, so it's back with the support team on a fresh fix-time target.",
    'Closed': "It's finished. You can rate how we did."
  };
  // Filled from GET /api/tickets/sla-targets (utils/sla.js on the
  // server), so the bot never quotes targets the server doesn't enforce.
  // Stays null if the fetch fails; slaHelp() then leaves the table out.
  var slaTargets = null;
  fetch(API_BASE + '/api/tickets/sla-targets', { headers: authHeaders() })
    .then(function (response) { return response.ok ? response.json() : null; })
    .then(function (rows) { if (Array.isArray(rows)) slaTargets = rows; })
    .catch(function (err) { console.error('SLA targets load error:', err); });

  // " (fix 4 hrs)" for a priority, or '' until slaTargets loads.
  function slaText(priority) {
    var row = (slaTargets || []).filter(function (r) { return r.priority === priority; })[0];
    return row ? ' (fix ' + escapeHtml(row.resolution) + ')' : '';
  }

  // ---- Rules: edit these to change what the bot knows ----
  // `words` are matched as whole words or phrases, in lower case.
  // `answer` is HTML written here (never user input), so tags like
  // <strong> and <br> work; it can also be a function returning HTML when
  // the text depends on loaded data. `buttons` are links: { label, href }.

  // Fixed answers. The first rule whose words appear in the message wins.
  var FAQ_RULES = [
    {
      words: ['password', 'reset password', 'forgot password', 'sign in', 'sign-in', 'log in', 'login', 'verification code', 'sign-in code', 'login code', "can't get in"],
      answer: "There are no passwords. Each time you sign in, we email a 6-digit code to your account's email address. " +
        "If it doesn't arrive, check your spam folder or use <strong>Resend</strong> on the code screen. " +
        "Can't remember which email you used? Use <strong>Find my account</strong> on the sign-in page and our team will help."
    },
    {
      words: ['attach', 'attachment', 'attachments', 'upload', 'screenshot', 'screenshots', 'file', 'files', 'logs'],
      answer: "You can attach screenshots, logs or documents on the new ticket form, up to <strong>5MB per file</strong> and <strong>7MB in total</strong> per message. " +
        "You can also send files to the agent in a ticket's chat.",
      buttons: [{ label: 'Create a ticket', href: 'ticket.html' }]
    },
    {
      words: ['category', 'categories', 'which team', 'team', 'teams', 'department'],
      answer: 'Pick the product the problem is with. It decides which team gets the ticket:<br>' +
        '<strong>RiskFlow Calibre</strong>: RiskFlow Calibre Support<br>' +
        '<strong>Symphony</strong>: Symphony Support<br>' +
        '<strong>Orcaa.ai</strong>: Orcaa.ai Support<br>' +
        '<strong>Credit Studio &amp; Onboard Studio</strong>: Credit Studio &amp; Onboard Studio Support',
      buttons: [{ label: 'Create a ticket', href: 'ticket.html' }]
    },
    {
      words: ['priority', 'priorities', 'which priority', 'how urgent'],
      answer: function () {
        return 'Choose the priority by how badly work is blocked:<br>' +
          '<strong>Critical</strong>: a service is down or many people are stopped' + slaText('Critical') + '<br>' +
          '<strong>High</strong>: you are blocked with no workaround' + slaText('High') + '<br>' +
          '<strong>Medium</strong>: it is slowing you down but there is a workaround' + slaText('Medium') + '<br>' +
          '<strong>Low</strong>: a question or minor issue' + slaText('Low');
      }
    }
  ];

  // Product knowledge. Until a product has a `summary` or `topics`, the
  // bot says it doesn't have that product's guides yet and offers an
  // agent instead. Each topic: { title, words, answer }.
  var PRODUCTS = [
    // From "Federation WhatsApp Starter Guide - Jul 2026" (12 pages) and
    // "Proposal: Symphony Chat Platform Integration with Local Ghanaian
    // SMS Gateway" (4 pages). Topics are checked in order, so the
    // specific ones come before the broad ones; the SMS overview is last
    // so a bare "sms" lands there.
    {
      name: 'Symphony',
      category: 'Symphony',
      words: ['symphony', 'whatsapp', 'federation', 'sms', 'hubtel', 'mnotify', 'arkesel'],
      summary: '<strong>Symphony Messaging</strong> is a secure, compliant messaging platform for financial services. ' +
        'Its <strong>WhatsApp Federation</strong> channel lets you chat with external contacts on WhatsApp from Symphony, ' +
        'and a proposed <strong>Ghana SMS integration</strong> sends outbound 2FA codes and account updates to +233 numbers.',
      topics: [
        {
          title: 'Blocking contacts',
          words: ['block', 'blocking', 'unblock', 'spam', 'abuse', 'fraud', 'fraudulent'],
          answer: 'You can block a <strong>WhatsApp Direct</strong> contact to stop unwanted, disruptive or fraudulent messages:<br>' +
            "• <strong>Desktop:</strong> open the contact's profile and select <strong>Block</strong>.<br>" +
            "• <strong>Mobile:</strong> open the contact's profile, tap the <strong>More</strong> menu, then <strong>Block</strong>.<br>" +
            'Pick a reason (Spam, Abuse, Compliance or Other), add notes if you like, and confirm. ' +
            "Use <strong>Unblock</strong> on their profile to undo it. Colleagues aren't blocked, and shared group chats stay active."
        },
        {
          title: 'Contact has no WhatsApp',
          words: ['unavailable', 'account not found', 'no whatsapp', 'not on whatsapp', "doesn't have whatsapp", 'does not have whatsapp', 'grayed out', 'greyed out', 'remove contact', 'remove a contact', 'wrong number'],
          answer: "If you onboard someone who doesn't have WhatsApp, their card shows <strong>Unavailable</strong>, they're grayed out and can't be added to rooms, " +
            "and a message in the room says their WhatsApp account can't be found.<br>" +
            'To remove them, select <strong>Learn more</strong> on their card or in the warning, then <strong>Remove</strong>. ' +
            'Ask them to create a WhatsApp account or give you the correct number, then onboard them again.<br>' +
            'Admins can also remove Federation contacts with the <strong>Federation Channels</strong> app from the Symphony Marketplace.'
        },
        {
          title: 'WhatsApp voice calls',
          words: ['call', 'calls', 'calling', 'voice', 'recording', 'recorded', 'callback', 'call back'],
          answer: "Users entitled to <strong>WhatsApp Direct</strong> with the <strong>Enable calls</strong> permission can call contacts. " +
            'WhatsApp Voice is an add-on on request, at extra cost.<br>' +
            '1. In a chat with a WhatsApp Direct contact, select the <strong>WhatsApp Call</strong> button.<br>' +
            '2. The contact gets a call permission request and must allow it. In regions where business-initiated calls are not allowed, ' +
            'you request a callback instead and the contact taps <strong>Call on WhatsApp</strong>.<br>' +
            '3. The call starts as soon as the contact gives permission.<br>' +
            'If the <strong>Enable call recording</strong> permission is on, both sides are told the call is recorded.'
        },
        {
          title: 'QR code & profile link',
          words: ['qr', 'qr code', 'profile link', 'whatsapp link', 'scan', 'share my profile', 'unsolicited chat'],
          answer: 'WhatsApp contacts can reach you by scanning your profile QR code:<br>' +
            '• <strong>Mobile:</strong> three-dot menu → <strong>Profile</strong> → QR code icon (top right) → choose the WhatsApp QR code.<br>' +
            '• <strong>Desktop:</strong> your profile picture (bottom left) → <strong>View profile</strong> → <strong>WhatsApp</strong> tab. You can also copy the link and send it.<br>' +
            'With <strong>WhatsApp Direct</strong>, scanning opens a chat with your number. With <strong>WhatsApp Connect</strong> (and the <em>Allow unsolicited chat requests</em> add-on), ' +
            'the contact sends a prefilled message to a bot and gets a link to a chat with you.'
        },
        {
          title: "24-hour window (messages not showing)",
          words: ['24-hour', '24 hour', '24 hours', '24h', 'not receiving', 'not getting', 'not seeing', "can't see", 'view message', 'template', 'templates', 'inactive', 'queued', 'delayed'],
          answer: "WhatsApp has a <strong>24-hour rule</strong>: if a contact hasn't been active for over 24 hours, new messages don't show automatically. " +
            'They see a reminder and the queued messages appear once they send a message or tap <strong>View Message</strong>.<br>' +
            'Ask your TAM or SA about <strong>WhatsApp interactive message templates</strong>, which deliver immediately without the 24-hour limit.'
        },
        {
          title: 'Chats & group chats',
          words: ['group', 'groups', 'group chat', 'native group', 'one-to-one', 'start a chat', 'new chat', 'more than 8', 'request to join'],
          answer: '<strong>One-to-one:</strong> select <strong>+</strong> (New Chat), search for the contact by name (or phone number on mobile), and start the chat.<br>' +
            '<strong>Group chat:</strong> on desktop select <strong>+</strong> → <strong>Create WhatsApp Group Chat</strong>; on mobile, three-dot menu → <strong>Create group</strong> → WhatsApp. ' +
            'Add contacts (at least one WhatsApp contact), name the group and create it.<br>' +
            '• <strong>Create as native WhatsApp group</strong> (add-on) is limited to 8 WhatsApp contacts. Uncheck it for a standard chat with more.<br>' +
            '• In a native group, each WhatsApp contact gets an invite link, taps <strong>Request to join</strong>, and is accepted automatically.'
        },
        {
          title: 'Managing chat rooms',
          words: ['add members', 'add member', 'add someone', 'remove member', 'remove from', 'owner', 'owners', 'rename', 'room name', 'promote', 'demote', 'chat details', 'members'],
          answer: '• <strong>Add members:</strong> desktop: <strong>Add members</strong> at the top of the chat. Mobile: tap the chat header → <strong>Members</strong> → <strong>+</strong>.<br>' +
            '• <strong>Remove, promote or demote:</strong> desktop: three-dot menu → <strong>Chat details</strong> → <strong>Members</strong> → the member\'s menu. ' +
            'Mobile: press the member\'s name on the Members screen. Options: Make an owner, Remove as owner, Remove from conversation.<br>' +
            '• <strong>Rename:</strong> desktop: pencil icon by the room name. Mobile: chat header → <strong>Edit</strong>.'
        },
        {
          title: 'Editing contacts',
          words: ['edit', 'edit contact', 'update contact', 'change name', 'change email', 'change details', 'incomplete', 'incomplete contact', 'unknown number'],
          answer: "Users and admins can update a WhatsApp contact's name, company and email.<br>" +
            "• <strong>Desktop:</strong> open the contact's profile (from search, or the chat's Members panel → <strong>View profile</strong>), select <strong>Edit Contact</strong>, then <strong>Save</strong>.<br>" +
            "• <strong>Mobile:</strong> open the profile, tap <strong>More</strong> → <strong>Edit</strong>, then <strong>Save</strong>.<br>" +
            "When someone not in your contacts messages your WhatsApp Direct number, an <strong>incomplete contact</strong> and chat are created automatically. " +
            "Edit it the same way; the chat name updates too.<br>" +
            "Contact details are shared company-wide, so changes affect every Federation user."
        },
        {
          title: 'What the contact sees',
          words: ['onboarding message', 'invite', 'invitation', 'contact see', 'client see', 'tap continue', 'receive', 'join'],
          answer: 'Once you add a WhatsApp contact, they get an onboarding message from Symphony Messaging on WhatsApp:<br>' +
            '1. They tap <strong>Continue</strong> in the chat.<br>' +
            '2. Depending on the setup, they reply or tap to connect with you.<br>' +
            '3. They can then chat securely with you on WhatsApp.<br>' +
            'Message templates and flows can be customized.'
        },
        {
          title: 'Adding WhatsApp contacts',
          words: ['add', 'adding', 'add contact', 'add a contact', 'new contact', 'create contact', 'create a contact', 'onboard', 'bulk', 'connect bot', 'already onboarded', "doesn't match", 'does not match', 'mismatch', 'contacts app', 'vcard', 'default app', 'address book'],
          answer: '• <strong>Desktop:</strong> select <strong>+</strong> (Create) or Connections → <strong>Add contact</strong>, choose <strong>WhatsApp</strong>, fill in first name, last name, company, email and phone, tick <em>Create a chat</em> if you want one, then <strong>Add</strong> and <strong>Confirm</strong>.<br>' +
            '• <strong>Mobile:</strong> tap <strong>+</strong> → <strong>Add contact</strong> → WhatsApp, fill in the details (email optional) or pick from your address book, then <strong>Add</strong> and <strong>Confirm</strong>. ' +
            "You can also share a contact from your phone's Contacts app to Symphony Messaging.<br>" +
            '• <strong>In bulk:</strong> use the <strong>Connect Bot</strong> (ask your TAM to enable it; see the Connect Bot User Guide on Symphony Docs).<br>' +
            "If a colleague already onboarded the contact, use the <strong>same email and phone number</strong>. The app warns you if they don't match."
        },
        {
          title: 'WhatsApp Connect vs Direct',
          words: ['whatsapp connect', 'whatsapp direct', 'shared number', 'dedicated number', 'difference', 'entitlement', 'entitled', 'federation channels'],
          answer: 'One WhatsApp Federation channel covers both:<br>' +
            '• <strong>WhatsApp Connect</strong>: shared WhatsApp numbers. Supports native WhatsApp groups (add-on) and unsolicited chat requests via a bot (add-on).<br>' +
            '• <strong>WhatsApp Direct</strong>: a dedicated WhatsApp number per user. Supports voice calls (add-on), blocking contacts, and incomplete contacts from unknown numbers. ' +
            "Its chats don't appear in the ROOMS tab of the WhatsApp extension app.<br>" +
            'The <strong>Federation Channels</strong> app in the Symphony Marketplace handles admin actions such as removing a contact.'
        },
        {
          title: 'Ghana SMS: number format',
          words: ['number format', 'phone format', 'e.164', 'e164', '233', 'normalize', 'normalise', 'sanitize', 'sanitise', 'leading 0', 'leading zero', 'country code'],
          answer: 'The SMS Integration Bridge normalizes Ghanaian numbers before calling the provider:<br>' +
            '• Strip spaces, dashes and the leading 0.<br>' +
            '• Add the country code <strong>233</strong> (or +233, depending on the provider).<br>' +
            '• Example: <strong>0244123456</strong> or <strong>+233 24 412 3456</strong> → <strong>233244123456</strong>'
        },
        {
          title: 'Ghana SMS: provider & Sender ID',
          words: ['hubtel', 'mnotify', 'arkesel', 'provider', 'providers', 'aggregator', 'contract', 'contracting', 'billing', 'credits', 'nca', 'dpc', 'regulatory', 'regulation', 'compliance', 'licence', 'license', 'sender id', 'sender name', 'mtn', 'telecel', 'airteltigo'],
          answer: '• <strong>Contract:</strong> the customer contracts directly with a local Ghanaian SMS provider (e.g. <strong>Hubtel</strong>, <strong>mNotify</strong> or <strong>Arkesel</strong>) that connects to MTN, Telecel and AT. ' +
            "Symphony is only the technical integration partner and doesn't resell SMS credits.<br>" +
            "• <strong>Compliance &amp; billing:</strong> the customer handles NCA and Data Protection Commission obligations, balances and volume tiers with the provider.<br>" +
            "• <strong>Sender ID:</strong> an alphanumeric ID of up to <strong>11 characters</strong> (e.g. SYM-2FA), registered through the provider under the customer's legal entity. " +
            "It usually needs a Business Registration Certificate, and stops messages being blocked as spam."
        },
        {
          title: 'Ghana SMS: security & rollout',
          words: ['masking', 'mask', 'rate limit', 'rate limiting', 'logs', 'logging', 'pii', 'firewall', 'timeline', 'how long', 'weeks', 'go live', 'rollout', 'implementation', 'testing'],
          answer: '<strong>Security:</strong><br>' +
            '• Outbound only, so no firewall changes for inbound internet traffic.<br>' +
            '• Logs mask codes and personal data (e.g. "Sent 2FA to 233244XXXXXX").<br>' +
            '• Rate limiting in the middleware prevents SMS spam and unexpected bills.<br>' +
            '<strong>Rollout (4 weeks):</strong><br>' +
            '1. Week 1: choose the provider, open the account, request the Sender ID.<br>' +
            '2. Week 2: build the Symphony bot and middleware.<br>' +
            '3. Week 3: end-to-end testing on MTN, Telecel and AT test numbers.<br>' +
            '4. Week 4: move to production and hand over to operations.'
        },
        {
          title: 'Ghana SMS: how it works',
          words: ['sms', 'text message', 'text messages', '2fa', 'otp', 'account update', 'account updates', 'middleware', 'bridge', 'outbound', 'inbound', 'reply', 'two-way', 'payload', 'flow'],
          answer: 'The proposed integration is <strong>outbound only</strong> (no incoming SMS), for 2FA codes and account updates to Ghanaian (+233) numbers:<br>' +
            '1. A workflow or security event in Symphony triggers a 2FA request or account update.<br>' +
            '2. A custom <strong>Symphony bot</strong> (BDK/REST API) catches the event.<br>' +
            '3. The bot POSTs the phone number and message to the internal <strong>SMS Integration Bridge</strong>.<br>' +
            "4. The bridge normalizes the number and sends it over HTTPS (API key / Bearer token) to the customer's Ghanaian SMS provider, which delivers it through MTN, Telecel or AT."
        }
      ]
    },
    // From "Riskflow Calibre Treasury Management Application Hardware
    // Architecture" (2 pages). Topics are checked in order, so the
    // specific ones come before the general overview words.
    {
      name: 'RiskFlow',
      category: 'RiskFlow Calibre',
      words: ['riskflow', 'risk flow', 'risk-flow', 'calibre', 'treasury management'],
      summary: '<strong>RiskFlow Calibre Treasury Management</strong> handles cash management, liquidity planning and FX trading, ' +
        'and connects securely to your Core Banking system. It runs on a secure multi-tier setup: firewalls, load balancers, ' +
        'application servers and a database cluster.',
      topics: [
        {
          title: 'Server setup & DR site',
          words: ['how many servers', 'server requirements', 'hardware requirements', 'requirements', 'dr', 'disaster recovery', 'recovery site', 'data recovery', 'co-habit', 'cohabit', 'same server', 'linux', 'docker', 'virtual', 'physical', 'vm'],
          answer: '• <strong>Treasury Web Server 1</strong> and <strong>Treasury App Server 1</strong> can share the same physical or virtual server.<br>' +
            '• <strong>Treasury Web Server 2</strong> and <strong>Treasury App Server 2</strong> can share the same physical or virtual server at the Data Recovery site.<br>' +
            '• The <strong>Linux service</strong> can run as a Docker service on Treasury App Server 1 if that server is physical. If App Server 1 is virtual, the Linux server has to be a separate server.'
        },
        {
          title: 'Firewalls & load balancers',
          words: ['firewall', 'firewalls', 'waf', 'web application firewall', 'load balancer', 'load balancers', 'load balancing', 'presentation layer', 'dmz'],
          answer: '• <strong>Web Application Firewall (WAF)</strong>: inspects incoming internet and intranet traffic for malicious attacks.<br>' +
            '• <strong>Load balancers</strong>: spread user requests evenly across the web and presentation servers.<br>' +
            '• <strong>Internal firewall</strong>: sits between the web servers and the app servers, separating the DMZ from the secure internal bank network.'
        },
        {
          title: 'Security & HSM',
          words: ['hsm', 'hardware security module', 'security', 'secure', 'keys', 'cryptographic', 'encryption', 'signing', 'certificates'],
          answer: '• <strong>Hardware Security Module (HSM)</strong>: stores the cryptographic keys and handles secure message signing for financial transactions. It connects to the Treasury App Servers.<br>' +
            '• <strong>Internal firewalls</strong>: separate the DMZ from the secure internal bank network.<br>' +
            '• <strong>WAF</strong>: screens incoming traffic for attacks before it reaches the application.'
        },
        {
          title: 'Core Banking integration',
          words: ['core banking', 't24', 'esb', 'enterprise service bus', 'api gateway', 'api', 'apis', 'integration', 'integrate', 'interface', 'mq', 'iso 8583', 'iso 20022', '8583', '20022', 'asp.net'],
          answer: '• <strong>Enterprise Service Bus (ESB) / API Gateway</strong> (ASP.NET API): translates and routes messages between Calibre and the Core Banking application.<br>' +
            '• <strong>Core Banking interface</strong>: connects securely over dedicated enterprise links (MQ, ISO 8583/20022, or secure APIs) directly to the Core Banking host. The Core Banking system shown is <strong>T24</strong>.'
        },
        {
          title: 'Database',
          words: ['database', 'databases', 'db', 'sql', 'mssql', 'sql server', 'cluster', 'high availability', 'ha', 'active-passive', 'active-active', 'data layer'],
          answer: 'The <strong>Treasury Database Cluster</strong> runs on <strong>MS SQL</strong>. It stores active transactional data, deal captures and user session states, ' +
            'with high availability (active-passive or active-active).'
        },
        {
          title: 'Web & application servers',
          words: ['web server', 'web servers', 'app server', 'app servers', 'application server', 'application servers', 'iis', 'treasury server', 'application layer', 'cash management', 'liquidity', 'fx', 'trading'],
          answer: '• <strong>Treasury Web Servers 1 &amp; 2</strong> (IIS): serve the web interface that internal users and branches use from their workstations.<br>' +
            '• <strong>Treasury App Servers 1 &amp; 2</strong>: process the cash management, liquidity planning and FX trading logic.'
        },
        {
          title: 'Architecture overview',
          words: ['architecture', 'layers', 'tiers', 'multi-tier', 'multitier', 'diagram', 'overview', 'infrastructure', 'how is it set up', 'how does it work'],
          answer: 'From the users down, each layer talks only to the next:<br>' +
            '1. <strong>Internal users / branches</strong>: web interface on their workstations<br>' +
            '2. <strong>Web Application Firewall</strong><br>' +
            '3. <strong>Load balancers</strong> (presentation layer)<br>' +
            '4. <strong>Treasury Web Servers 1 &amp; 2</strong> (IIS)<br>' +
            '5. <strong>Internal firewall</strong><br>' +
            '6. <strong>Treasury App Servers 1 &amp; 2</strong>, linked to the <strong>HSM</strong><br>' +
            '7. <strong>ESB / API Gateway</strong> (ASP.NET API, integration &amp; security layer)<br>' +
            '8. <strong>Treasury DB cluster</strong> (MS SQL), linked to the <strong>Core Banking system</strong> (T24)'
        }
      ]
    },
    // No guides yet: productHelp() offers an agent or a new ticket.
    {
      name: 'Orcaa.ai',
      category: 'Orcaa.ai',
      words: ['orcaa', 'orcaa.ai', 'orca'],
      summary: '',
      topics: []
    },
    {
      name: 'Credit Studio & Onboard Studio',
      category: 'Credit Studio & Onboard Studio',
      words: ['credit studio', 'onboard studio', 'onboarding studio'],
      summary: '',
      topics: []
    }
  ];

  // Words that mean "this is an emergency": the bot steers them to a
  // Critical ticket (or the agent on an existing one).
  var URGENT_WORDS = ['urgent', 'outage', 'emergency', 'asap', 'is down', 'went down', 'everyone', 'nobody can', 'no one can', 'production'];

  // Words for filtering the customer's own tickets ("any escalated
  // tickets?", "show my high priority network tickets").
  var STATUS_WORDS = { 'escalated': 'Escalated', 'waiting': 'Waiting', 'resolved': 'Resolved', 'closed': 'Closed', 'reopened': 'Reopened', 'in progress': 'In Progress', 'assigned': 'Assigned' };
  var PRIORITY_WORDS = { 'critical': 'Critical', 'high': 'High', 'medium': 'Medium', 'low': 'Low' };
  var CATEGORY_WORDS = { 'riskflow': 'RiskFlow Calibre', 'calibre': 'RiskFlow Calibre', 'symphony': 'Symphony', 'orcaa': 'Orcaa.ai', 'credit studio': 'Credit Studio & Onboard Studio', 'onboard studio': 'Credit Studio & Onboard Studio' };
  var LIST_WORDS = ['which', 'any', 'show', 'list', 'how many', 'do i have', 'tickets'];

  document.body.classList.add('has-helpbot');

  var launcher = document.createElement('button');
  launcher.type = 'button';
  launcher.className = 'helpbot-launcher';
  launcher.setAttribute('aria-label', 'Open the help assistant');
  launcher.setAttribute('aria-expanded', 'false');
  launcher.innerHTML = '<span aria-hidden="true">?</span>';

  var panel = document.createElement('div');
  panel.className = 'helpbot-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Help assistant');
  panel.hidden = true;
  panel.innerHTML =
    '<div class="helpbot-head">' +
      '<div><p class="helpbot-title">Help assistant</p><p class="helpbot-sub">Automated · answers from your tickets</p></div>' +
      '<button type="button" class="helpbot-close" aria-label="Close the help assistant">✕</button>' +
    '</div>' +
    '<div class="helpbot-log" aria-live="polite"></div>' +
    '<form class="helpbot-form">' +
      '<input type="text" class="helpbot-input" maxlength="300" autocomplete="off" placeholder="Ask about your tickets…" aria-label="Message the help assistant">' +
      '<button type="submit" class="helpbot-send">Send</button>' +
    '</form>';

  document.body.appendChild(panel);
  document.body.appendChild(launcher);

  var log = panel.querySelector('.helpbot-log');
  var form = panel.querySelector('.helpbot-form');
  var input = panel.querySelector('.helpbot-input');
  var greeted = false;

  function openBot() {
    panel.hidden = false;
    launcher.setAttribute('aria-expanded', 'true');
    launcher.classList.add('open');
    if (!greeted) { greeted = true; greet(); }
    input.focus();
  }
  function closeBot() {
    panel.hidden = true;
    launcher.setAttribute('aria-expanded', 'false');
    launcher.classList.remove('open');
    launcher.focus();
  }
  launcher.addEventListener('click', function () { panel.hidden ? openBot() : closeBot(); });
  panel.querySelector('.helpbot-close').addEventListener('click', closeBot);
  panel.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeBot(); });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    var text = input.value.trim();
    if (!text) return;
    input.value = '';
    handle(text);
  });

  // ---- Rendering ----
  // Bot messages are HTML strings; every value that came from a ticket or
  // the profile goes through escapeHtml() where it's concatenated in.
  function addMessage(who, html) {
    var el = document.createElement('div');
    el.className = 'helpbot-msg helpbot-' + who;
    el.innerHTML = html;
    log.appendChild(el);
    log.scrollTop = log.scrollHeight;
  }

  // Each choice is { label, run } (answered in the chat) or { label, href }
  // (navigates away).
  function addChoices(choices) {
    var row = document.createElement('div');
    row.className = 'helpbot-choices';
    choices.forEach(function (c) {
      var el;
      if (c.href) {
        el = document.createElement('a');
        el.href = c.href;
      } else {
        el = document.createElement('button');
        el.type = 'button';
        el.addEventListener('click', function () { handle(c.label, c.run); });
      }
      el.className = 'helpbot-chip';
      el.textContent = c.label;
      row.appendChild(el);
    });
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
  }

  function reply(html, choices) {
    addMessage('bot', html);
    if (choices && choices.length) addChoices(choices);
  }

  // Echoes what the customer said, clears the old choice buttons so only
  // the latest set is clickable, then answers after a short pause.
  function handle(text, run) {
    log.querySelectorAll('.helpbot-choices').forEach(function (row) { row.remove(); });
    addMessage('user', escapeHtml(text));
    setTimeout(function () { (run || answer)(text); }, 300);
  }

  // ---- Ticket helpers ----
  function isOpen(t) { return t.status !== 'Resolved' && t.status !== 'Closed'; }
  function findTicket(id) { return getTickets().filter(function (t) { return t.id.toUpperCase() === id; })[0]; }
  function chatLink(t) { return 'ticket-chat.html?ticket=' + encodeURIComponent(t.id) + '&role=customer'; }
  function shortSubject(t) { return t.subject.length > 26 ? t.subject.slice(0, 25) + '…' : t.subject; }
  function ticketLine(t) { return '<strong>' + escapeHtml(t.id) + '</strong> · ' + escapeHtml(t.subject) + ' (' + escapeHtml(t.status) + ')'; }
  function ticketChoice(t) { return { label: shortSubject(t) + ' · ' + t.status, run: function () { describeTicket(t.id.toUpperCase()); } }; }

  // Opens the ticket in the page's detail card and scrolls to `targetId`
  // (or the card itself), so the customer can use the real buttons there.
  function showOnPage(t, targetId) {
    showTicketDetails(t);
    var target = (targetId && document.getElementById(targetId)) || dash;
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  function menuChoices() {
    return [
      { label: 'My tickets', run: summarize },
      { label: 'Talk to an agent', run: contactAgent },
      { label: 'Report a new problem', run: newTicket },
      { label: 'Our products', run: productsMenu },
      { label: 'How long will it take?', run: slaHelp },
      { label: 'What do the statuses mean?', run: function () { statusHelp(''); } }
    ];
  }

  function linkButtons(buttons) {
    return (buttons || []).map(function (b) { return { label: b.label, href: b.href }; });
  }

  function productFor(q) {
    return PRODUCTS.filter(function (p) { return has(q, p.words); })[0];
  }

  // ---- Answers ----
  function greet() {
    var first = (portalUser.name || '').trim().split(/\s+/)[0];
    var html = 'Hi' + (first ? ' ' + escapeHtml(first) : '') + ". I'm an automated assistant. I can look up your tickets and point you to the right place.";
    var waiting = getTickets().filter(function (t) { return t.status === 'Resolved' || t.status === 'Waiting'; });
    if (waiting.length) {
      html += '<br><br><strong>' + waiting.length + (waiting.length === 1 ? ' ticket is' : ' tickets are') + ' waiting on you:</strong><br>' +
        waiting.map(ticketLine).join('<br>');
    }
    reply(html, menuChoices());
  }

  function summarize() {
    if (!getTickets().length) {
      return reply("You don't have any tickets yet.", [{ label: 'Report a new problem', run: newTicket }]);
    }
    var open = getTickets().filter(isOpen);
    var resolved = getTickets().filter(function (t) { return t.status === 'Resolved'; });
    var closed = getTickets().filter(function (t) { return t.status === 'Closed'; });
    var html = 'You have <strong>' + getTickets().length + '</strong> ticket' + (getTickets().length === 1 ? '' : 's') + ': ' +
      open.length + ' open, ' + resolved.length + ' resolved (waiting for you to confirm), ' + closed.length + ' closed.';
    if (open.length) html += '<br><br>Open:<br>' + open.slice(0, 5).map(ticketLine).join('<br>');
    if (open.length > 5) html += '<br>…and ' + (open.length - 5) + ' more in "Your tickets" below.';
    var pick = open.concat(resolved).slice(0, 4);
    reply(html + (pick.length ? '<br><br>Pick one for details:' : ''), pick.map(ticketChoice));
  }

  function describeTicket(id) {
    var t = findTicket(id);
    if (!t) {
      return reply("I can't find <strong>" + escapeHtml(id) + '</strong> among your tickets. Check the number, or pick one of yours:',
        getTickets().slice(0, 4).map(ticketChoice));
    }
    var now = Date.now();
    var html = ticketLine(t) + '<br>' + escapeHtml(STATUS_HELP[t.status] || '') +
      '<br><br>Priority: ' + escapeHtml(t.priority) +
      '<br>Team: ' + escapeHtml(t.team || '—') +
      '<br>Agent: ' + escapeHtml(t.assignedAgent || 'not assigned yet');
    if (isOpen(t) && t.resolutionDueAt) {
      var alertInfo = slaAlert(t, now);
      if (t.slaPausedAt) html += '<br>Fix-time target: paused while we wait on you.';
      else html += '<br>Fix-time target: ' + escapeHtml(new Date(t.resolutionDueAt).toLocaleString()) + ' (' + escapeHtml(fmtSlaRelative(new Date(t.resolutionDueAt).getTime(), now)) + ')';
      if (alertInfo && alertInfo.level === 'breached') html += "<br><strong>This one is past its target.</strong> Sending the agent a message will flag it.";
    }

    var choices = [];
    if (t.status === 'Resolved') choices.push({ label: 'Confirm or reopen it', run: function () { showOnPage(t, 'resolutionRow'); reply('It\'s open on the page. Use <strong>Confirm fix ✓</strong> if it works, or <strong>Reopen ticket</strong> if it doesn\'t.'); } });
    if (t.status === 'Closed' && !t.csat) choices.push({ label: 'Rate this ticket', run: function () { showOnPage(t, 'csatPanel'); reply('The rating form is open on the page.'); } });
    if (t.status !== 'Closed') choices.push({ label: 'Message the agent', href: chatLink(t) });
    choices.push({ label: 'Show it on the page', run: function () { showOnPage(t); reply("Done, it's open on the page."); } });
    reply(html, choices);
  }

  function contactAgent() {
    var open = getTickets().filter(function (t) { return t.status !== 'Closed'; });
    if (!open.length) {
      return reply("You don't have an open ticket to message on. Create one and an agent will reply on it.",
        [{ label: 'Create a ticket', href: 'ticket.html' }]);
    }
    reply('To talk to a person, message the agent on the ticket. Which one is it about?',
      open.slice(0, 4).map(function (t) { return { label: shortSubject(t), href: chatLink(t) }; })
        .concat([{ label: "It's something new", href: 'ticket.html' }]));
  }

  function newTicket() {
    reply('Report it with the new ticket form. Pick the product (RiskFlow Calibre, Symphony, Orcaa.ai, or Credit Studio &amp; Onboard Studio) and a priority, and describe what happened. Attach screenshots if you have them.',
      [{ label: 'Create a ticket', href: 'ticket.html' }]);
  }

  function reopenHelp() {
    var resolved = getTickets().filter(function (t) { return t.status === 'Resolved'; });
    var html = 'You can reopen a ticket while it\'s <strong>Resolved</strong>. Open it and press <strong>Reopen ticket</strong>. ' +
      'A <strong>Closed</strong> ticket can\'t be reopened, so create a new one and mention the old ticket number.';
    var choices = resolved.slice(0, 4).map(function (t) {
      return { label: 'Reopen ' + shortSubject(t), run: function () { showOnPage(t, 'resolutionRow'); reply("It's open on the page. Press <strong>Reopen ticket</strong>."); } };
    });
    choices.push({ label: 'Create a ticket', href: 'ticket.html' });
    reply(html, choices);
  }

  function closeHelp() {
    var resolved = getTickets().filter(function (t) { return t.status === 'Resolved'; });
    var unrated = getTickets().filter(function (t) { return t.status === 'Closed' && !t.csat; });
    if (!resolved.length && !unrated.length) {
      return reply("Nothing is waiting for you to confirm or rate right now. Once an agent marks a ticket Resolved, you'll be able to confirm the fix and then rate it.");
    }
    var choices = resolved.slice(0, 3).map(function (t) {
      return { label: 'Confirm ' + shortSubject(t), run: function () { showOnPage(t, 'resolutionRow'); reply("It's open on the page. Press <strong>Confirm fix ✓</strong>."); } };
    }).concat(unrated.slice(0, 3).map(function (t) {
      return { label: 'Rate ' + shortSubject(t), run: function () { showOnPage(t, 'csatPanel'); reply('The rating form is open on the page.'); } };
    }));
    reply('Confirming a fix closes the ticket. After that you can rate how we did.', choices);
  }

  function slaHelp() {
    var html = 'Every ticket has a fix target, set by its priority.<br>' +
      (slaTargets
        ? slaTargets.map(function (r) {
            return '<strong>' + escapeHtml(r.priority) + '</strong>: fix ' + escapeHtml(r.resolution);
          }).join('<br>')
        : "I couldn't load the target table just now, but each ticket's own target is shown when you pick it.") +
      '<br><br>The clocks run around the clock. The fix clock pauses while a ticket is Waiting on you, and while it\'s Resolved and waiting for you to confirm or reopen.';
    var open = getTickets().filter(isOpen);
    reply(html + (open.length ? '<br><br>Want the target for one of yours?' : ''), open.slice(0, 4).map(ticketChoice));
  }

  function statusHelp(q) {
    // Whole words, so "unassigned" doesn't pick up Assigned.
    var named = Object.keys(STATUS_HELP).filter(function (s) { return has(q, [s.toLowerCase()]); });
    var list = named.length ? named : Object.keys(STATUS_HELP);
    reply(list.map(function (s) { return '<strong>' + s + '</strong>: ' + escapeHtml(STATUS_HELP[s]); }).join('<br>'));
  }

  function accountHelp() {
    reply('Your account:<br>Name: ' + escapeHtml(portalUser.name) +
      '<br>Email: ' + escapeHtml(portalUser.email) +
      '<br>ID: ' + escapeHtml(portalUser.id) +
      "<br><br>You can't change these from the portal yet. Message an agent on any ticket and they'll update them for you.",
      [{ label: 'Talk to an agent', run: contactAgent }]);
  }

  function signOutHelp() {
    reply('Use <strong>Sign out</strong> at the top right to sign out here. <strong>Sign out all devices</strong> ends your session everywhere, including this browser. Use it if you signed in on a shared or lost device.');
  }

  function productsMenu() {
    reply('These are the products we support. Pick one to see what I can help with:', PRODUCTS.map(function (p) {
      return { label: p.name, run: function () { productHelp(p, ''); } };
    }));
  }

  function productHelp(p, q) {
    var report = { label: 'Report a ' + p.name + ' problem', href: 'ticket.html?category=' + encodeURIComponent(p.category) };
    var related = getTickets().filter(function (t) {
      return isOpen(t) && (t.category === p.category || (t.service && has(t.service.toLowerCase(), p.words)));
    });
    var relatedHtml = related.length
      ? '<br><br>Your open ' + p.name + ' tickets:<br>' + related.slice(0, 3).map(ticketLine).join('<br>')
      : '';
    var relatedChoices = related.slice(0, 2).map(ticketChoice);

    if (!p.summary && !p.topics.length) {
      return reply("I don't have " + p.name + ' guides yet. An agent can answer your question, or you can report a problem.' + relatedHtml,
        relatedChoices.concat([{ label: 'Talk to an agent', run: contactAgent }, report]));
    }

    var topic = p.topics.filter(function (tp) { return has(q, tp.words); })[0];
    if (topic) {
      return reply('<strong>' + p.name + ': ' + topic.title + '</strong><br>' + topic.answer + relatedHtml,
        relatedChoices.concat([report]));
    }

    var topicChoices = p.topics.map(function (tp) {
      return { label: tp.title, run: function () { reply('<strong>' + p.name + ': ' + tp.title + '</strong><br>' + tp.answer, [report]); } };
    });
    reply((p.summary || p.name) + (p.topics.length ? '<br><br>What do you need help with?' : '') + relatedHtml,
      topicChoices.concat(relatedChoices, [report]));
  }

  function urgentHelp(q) {
    var p = productFor(q);
    var href = 'ticket.html?priority=Critical' + (p ? '&category=' + encodeURIComponent(p.category) : '');
    var open = getTickets().filter(function (t) { return t.status !== 'Closed'; });
    reply("If a service is down or it's stopping many people from working, raise a <strong>Critical</strong> ticket" + slaText('Critical') + '.' +
      (open.length ? "<br><br>If it's about a ticket you already have, message the agent there instead so it isn't split in two." : ''),
      [{ label: 'Create a Critical ticket', href: href }].concat(open.slice(0, 3).map(function (t) {
        return { label: 'Message on ' + shortSubject(t), href: chatLink(t) };
      })));
  }

  // Returns false when the message has no filter words, so answer() can
  // move on to the next topic.
  function ticketQuery(q) {
    if (!has(q, LIST_WORDS)) return false;
    var pick = function (map) { return Object.keys(map).filter(function (w) { return has(q, [w]); }).map(function (w) { return map[w]; }); };
    var statuses = pick(STATUS_WORDS);
    var priorities = pick(PRIORITY_WORDS);
    var categories = pick(CATEGORY_WORDS);
    var wantOpen = has(q, ['open']);
    if (!statuses.length && !priorities.length && !categories.length && !wantOpen) return false;

    var matches = getTickets().filter(function (t) {
      if (statuses.length && statuses.indexOf(t.status) === -1) return false;
      if (priorities.length && priorities.indexOf(t.priority) === -1) return false;
      if (categories.length && categories.indexOf(t.category) === -1) return false;
      if (wantOpen && !statuses.length && !isOpen(t)) return false;
      return true;
    });
    var label = escapeHtml(statuses.concat(priorities.map(function (p) { return p + ' priority'; }), categories, wantOpen && !statuses.length ? ['open'] : []).join(', '));
    if (!matches.length) {
      reply("You don't have any tickets matching <strong>" + label + '</strong>.', [{ label: 'All my tickets', run: summarize }]);
      return true;
    }
    reply(matches.length + ' ticket' + (matches.length === 1 ? '' : 's') + ' matching <strong>' + label + '</strong>:<br>' +
      matches.slice(0, 6).map(ticketLine).join('<br>') +
      (matches.length > 6 ? '<br>…and ' + (matches.length - 6) + ' more in "Your tickets" below.' : ''),
      matches.slice(0, 4).map(ticketChoice));
    return true;
  }

  function fallback() {
    reply("Sorry, I'm a simple assistant and didn't catch that. Try a ticket number (like TKT-2026-123456), or pick a topic:", menuChoices());
  }

  // Whole-word match, so "hi" doesn't fire on "this".
  function has(q, words) {
    return words.some(function (w) {
      return new RegExp('\\b' + w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b').test(q);
    });
  }

  // Topic order matters: the specific ones ("reopen", "what does waiting
  // mean") are checked before the broad ones ("open", "ticket").
  function answer(text) {
    var q = text.toLowerCase();
    var idMatch = text.match(TICKET_ID_RE);
    if (idMatch) return describeTicket(idMatch[0].toUpperCase());
    if (has(q, URGENT_WORDS)) return urgentHelp(q);
    if (has(q, ['sign out', 'log out', 'logout', 'signout', 'devices'])) return signOutHelp();
    if (has(q, ['reopen', 'not fixed', 'still broken', 'came back', 'happening again'])) return reopenHelp();
    if (has(q, ['mean', 'means', 'meaning', 'statuses'])) return statusHelp(q);
    var product = productFor(q);
    if (product) return productHelp(product, q);
    if (has(q, ['product', 'products'])) return productsMenu();
    if (has(q, ['sla', 'how long', 'when will', 'eta', 'deadline', 'due', 'target', 'overdue', 'late'])) return slaHelp();
    if (ticketQuery(q)) return;
    var faq = FAQ_RULES.filter(function (r) { return has(q, r.words); })[0];
    if (faq) return reply(typeof faq.answer === 'function' ? faq.answer() : faq.answer, linkButtons(faq.buttons));
    if (has(q, ['confirm', 'rate', 'rating', 'feedback', 'stars', 'close'])) return closeHelp();
    if (has(q, ['human', 'agent', 'person', 'someone', 'speak', 'talk', 'message', 'chat', 'contact', 'call'])) return contactAgent();
    if (has(q, ['status', 'my tickets', 'my ticket', 'progress', 'update', 'open tickets'])) return summarize();
    if (has(q, ['new', 'create', 'raise', 'report', 'submit', 'problem', 'issue', 'broken', 'not working', 'error', 'help me'])) return newTicket();
    if (has(q, ['ticket', 'tickets'])) return summarize();
    if (has(q, ['email', 'account', 'name', 'phone', 'profile', 'details', 'department'])) return accountHelp();
    if (has(q, ['thank', 'thanks', 'cheers'])) return reply("You're welcome. Anything else?", menuChoices());
    if (has(q, ['hi', 'hello', 'hey', 'morning', 'afternoon', 'evening', 'menu', 'help', 'start'])) return reply('What can I help with?', menuChoices());
    fallback();
  }
}
