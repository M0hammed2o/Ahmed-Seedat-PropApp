/*
 * Cemetery website widget (2026-11-19). Adds published prices, available-grave counts, an enquiry form and a link to
 * the customer portal to a cemetery's EXISTING website, without rebuilding it.
 *
 *   <div id="cemetery-widget"></div>
 *   <script src="https://<app host>/embed/cemetery-widget.js" data-key="<public key>"
 *           data-target="cemetery-widget" data-show="prices,availability,enquiry,portal" defer></script>
 *
 * Safety:
 *   - Shows only what the cemetery has chosen to publish (website settings). No personal data and no grave references.
 *   - Requests go to the public API, which accepts this website only if its origin is on the cemetery's allow-list,
 *     and is rate limited.
 *   - Every value from the API is inserted as text (textContent), never as HTML.
 *   - An enquiry only asks staff to follow up. It never reserves a grave or books anything.
 */
(function () {
  'use strict';
  var script = document.currentScript;
  if (!script) return;
  var key = script.getAttribute('data-key') || '';
  if (!/^[0-9a-f]{36}$/.test(key)) return;
  var base = new URL(script.src).origin;
  var target = document.getElementById(script.getAttribute('data-target') || 'cemetery-widget');
  if (!target) return;
  var show = (script.getAttribute('data-show') || 'prices,availability,enquiry,portal').split(',');
  function wants(part) {
    return show.indexOf(part) !== -1;
  }

  var css =
    '.cw{font:inherit;color:inherit;max-width:720px}.cw h3{margin:1em 0 .4em;font-size:1.1em}' +
    '.cw table{border-collapse:collapse;width:100%}.cw td,.cw th{padding:.35em .5em;border-bottom:1px solid #ddd;text-align:left}' +
    '.cw td.n{text-align:right;white-space:nowrap}.cw label{display:block;margin:.5em 0 .2em}' +
    '.cw input,.cw textarea,.cw select{width:100%;box-sizing:border-box;padding:.45em;font:inherit;border:1px solid #bbb;border-radius:6px}' +
    '.cw .ck{display:flex;gap:.5em;align-items:flex-start}.cw .ck input{width:auto;margin-top:.25em}' +
    '.cw button{margin-top:.8em;padding:.55em 1.1em;font:inherit;border:0;border-radius:6px;background:#1f3b57;color:#fff;cursor:pointer}' +
    '.cw button[disabled]{opacity:.6}.cw .hp{position:absolute;left:-9999px}.cw .msg{margin-top:.6em}.cw .err{color:#b00020}' +
    '.cw .small{font-size:.85em;opacity:.8}';
  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  function el(tag, attrs, text) {
    var e = document.createElement(tag);
    if (attrs)
      Object.keys(attrs).forEach(function (k) {
        e.setAttribute(k, attrs[k]);
      });
    if (text != null) e.textContent = String(text);
    return e;
  }
  function rand(n) {
    var v = Number(n);
    if (!isFinite(v)) return '';
    return 'R ' + v.toLocaleString('en-ZA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  var root = el('div', { class: 'cw' });
  target.appendChild(root);
  var loading = el('p', { class: 'small' }, 'Loading…');
  root.appendChild(loading);

  fetch(base + '/api/v1/public/cemetery/catalogue?key=' + encodeURIComponent(key), {
    credentials: 'omit',
  })
    .then(function (r) {
      if (!r.ok) throw new Error('unavailable');
      return r.json();
    })
    .then(render)
    .catch(function () {
      loading.textContent = 'This information is not available right now.';
    });

  function render(data) {
    root.removeChild(loading);
    var cemeteries = Array.isArray(data.cemeteries) ? data.cemeteries : [];
    cemeteries.forEach(function (c) {
      if (cemeteries.length > 1) root.appendChild(el('h3', null, c.name));
      if (wants('prices') && Array.isArray(c.packages) && c.packages.length) {
        root.appendChild(el('h3', null, 'Prices'));
        var t = el('table');
        c.packages.forEach(function (p) {
          var tr = el('tr');
          var name = el('td');
          name.appendChild(el('div', null, p.name));
          if (p.description) name.appendChild(el('div', { class: 'small' }, p.description));
          tr.appendChild(name);
          tr.appendChild(el('td', { class: 'n' }, rand(p.total)));
          t.appendChild(tr);
        });
        root.appendChild(t);
        var vat = c.packages[0] && c.packages[0].vat_included;
        root.appendChild(
          el(
            'p',
            { class: 'small' },
            vat ? 'Prices include VAT.' : 'Prices in South African rand.',
          ),
        );
      }
      if (wants('availability') && Array.isArray(c.sections) && c.sections.length) {
        root.appendChild(el('h3', null, 'Graves available'));
        var s = el('table');
        c.sections.forEach(function (sec) {
          var tr = el('tr');
          tr.appendChild(el('td', null, sec.name || sec.code));
          tr.appendChild(el('td', { class: 'n' }, sec.available));
          s.appendChild(tr);
        });
        root.appendChild(s);
      }
    });
    if (
      wants('enquiry') &&
      (data.accepts_enquiries || data.accepts_reservation_requests) &&
      data.consent_text
    ) {
      root.appendChild(form(data, cemeteries));
    }
    if (wants('portal') && data.portal_enabled) {
      var p = el('p');
      var a = el(
        'a',
        { href: base + '/c/' + key + '/portal', rel: 'noopener' },
        'Customer portal: view your account',
      );
      p.appendChild(a);
      root.appendChild(p);
    }
  }

  function field(f, label, input) {
    var id = 'cw-' + Math.random().toString(36).slice(2);
    input.id = id;
    f.appendChild(el('label', { for: id }, label));
    f.appendChild(input);
    return input;
  }

  function form(data, cemeteries) {
    var f = el('form', { novalidate: '' });
    f.appendChild(el('h3', null, 'Send an enquiry'));
    var kind = null;
    if (data.accepts_enquiries && data.accepts_reservation_requests) {
      kind = field(f, 'What would you like?', el('select'));
      kind.appendChild(el('option', { value: 'enquiry' }, 'A question'));
      kind.appendChild(
        el(
          'option',
          { value: 'reservation_request' },
          'To reserve a grave (staff will contact you)',
        ),
      );
    }
    var name = field(f, 'Your name', el('input', { autocomplete: 'name', maxlength: '200' }));
    var phone = field(
      f,
      'Phone (optional if you give an e-mail)',
      el('input', { autocomplete: 'tel', inputmode: 'tel' }),
    );
    var email = field(
      f,
      'E-mail (optional if you give a phone)',
      el('input', { type: 'email', autocomplete: 'email' }),
    );
    var message = field(f, 'Message', el('textarea', { rows: '4', maxlength: '2000' }));
    var hp = el('input', {
      class: 'hp',
      tabindex: '-1',
      autocomplete: 'off',
      'aria-hidden': 'true',
      name: 'website',
    });
    f.appendChild(hp);
    var ckWrap = el('div', { class: 'ck' });
    var consent = el('input', { type: 'checkbox', id: 'cw-consent' });
    ckWrap.appendChild(consent);
    ckWrap.appendChild(el('label', { for: 'cw-consent' }, data.consent_text));
    f.appendChild(ckWrap);
    var button = el('button', { type: 'submit' }, 'Send');
    f.appendChild(button);
    var msg = el('p', { class: 'msg', role: 'status' });
    f.appendChild(msg);

    f.addEventListener('submit', function (ev) {
      ev.preventDefault();
      msg.className = 'msg';
      if (!consent.checked) {
        msg.className = 'msg err';
        msg.textContent = 'Tick the box to agree to be contacted.';
        return;
      }
      button.disabled = true;
      msg.textContent = 'Sending…';
      var body = {
        key: key,
        kind: kind ? kind.value : data.accepts_enquiries ? 'enquiry' : 'reservation_request',
        fullName: name.value,
        phone: phone.value || null,
        email: email.value || null,
        message: message.value || null,
        consent: true,
        consentText: data.consent_text,
        website: hp.value,
        cemeteryId: cemeteries.length === 1 ? cemeteries[0].id : null,
      };
      fetch(base + '/api/v1/public/cemetery/enquiries', {
        method: 'POST',
        credentials: 'omit',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      })
        .then(function (r) {
          return r
            .json()
            .catch(function () {
              return {};
            })
            .then(function (j) {
              return { ok: r.ok, status: r.status, json: j };
            });
        })
        .then(function (res) {
          button.disabled = false;
          if (res.ok) {
            f.reset();
            msg.textContent =
              'Thank you. Your enquiry was received' +
              (res.json.reference ? ' (reference ' + res.json.reference + ')' : '') +
              '. Our staff will contact you.';
            return;
          }
          msg.className = 'msg err';
          var e = res.json && res.json.error;
          if (e && e.code === 'captcha_failed') {
            msg.textContent = 'Please use our enquiry page instead: ';
            msg.appendChild(
              el('a', { href: base + '/c/' + key, rel: 'noopener' }, 'open the enquiry page'),
            );
          } else {
            msg.textContent =
              (e && e.message) || 'Your enquiry could not be sent. Please try again or phone us.';
          }
        })
        .catch(function () {
          button.disabled = false;
          msg.className = 'msg err';
          msg.textContent = 'Your enquiry could not be sent. Please try again or phone us.';
        });
    });
    return f;
  }
})();
