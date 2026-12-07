// Mobile menu toggle + Join form submission to POST /api/signup (shared forms service)
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(email: string): boolean {
  if (!EMAIL_RE.test(email) || email.length > 254) return false;
  const local = email.slice(0, email.indexOf('@'));
  return !local.includes('..');
}

export function bindTruInteractions(doc: Document = document, fetchFn: typeof fetch = fetch) {
  const toggleBtn = doc.getElementById('mobile-menu-toggle');
  const mobileMenu = doc.getElementById('mobile-menu');
  const openIcon = doc.getElementById('menu-icon-open');
  const closeIcon = doc.getElementById('menu-icon-close');

  if (toggleBtn && mobileMenu) {
    toggleBtn.addEventListener('click', () => {
      const isHidden = mobileMenu.classList.toggle('hidden');
      toggleBtn.setAttribute('aria-expanded', String(!isHidden));
      openIcon?.classList.toggle('hidden', !isHidden);
      closeIcon?.classList.toggle('hidden', isHidden);
    });
    mobileMenu.querySelectorAll('a').forEach((link) => {
      link.addEventListener('click', () => {
        mobileMenu.classList.add('hidden');
        toggleBtn.setAttribute('aria-expanded', 'false');
        openIcon?.classList.remove('hidden');
        closeIcon?.classList.add('hidden');
      });
    });
  }

  const form = doc.getElementById('tru-join-form') as HTMLFormElement | null;
  const formWrap = doc.getElementById('tru-join-form-wrap');
  const successWrap = doc.getElementById('tru-join-success');
  const errorBox = doc.getElementById('tru-join-error');
  const submitBtn = doc.getElementById('tru-join-submit') as HTMLButtonElement | null;

  if (!form || !submitBtn) return;

  const showError = (msg: string) => {
    if (!errorBox) return;
    errorBox.textContent = msg;
    errorBox.classList.remove('hidden');
  };

  let pending = false;

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (pending) return;

    const getVal = (id: string) =>
      ((doc.getElementById(id) as HTMLInputElement | null)?.value ?? '').trim();

    const payload = {
      firstName: getVal('firstName'),
      lastName: getVal('lastName'),
      email: getVal('email'),
      phone: getVal('phone'),
      county: getVal('county'),
      website: getVal('website'),
    };

    // Validate required fields and email format locally so typos never get
    // silently dropped by the server botGate or consume rate-limit quota.
    if (!payload.firstName || !payload.lastName || !payload.email) {
      showError('Please enter your first name, last name, and email address.');
      return;
    }
    if (!isValidEmail(payload.email)) {
      showError('Please enter a valid email address.');
      return;
    }

    pending = true;
    submitBtn.disabled = true;
    submitBtn.textContent = 'Signing Up...';
    if (errorBox) {
      errorBox.textContent = '';
      errorBox.classList.add('hidden');
    }

    try {
      const response = await fetchFn('/api/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });

      if (response.ok) {
        formWrap?.classList.add('hidden');
        successWrap?.classList.remove('hidden');
        return;
      }

      let message = 'Unable to complete signup. Please try again.';
      try {
        const data = (await response.json()) as { error?: unknown };
        if (typeof data?.error === 'string' && data.error.trim()) {
          message = data.error.trim();
        }
      } catch {
        // Use fallback message
      }
      if (response.status === 429) {
        message = 'Too many attempts. Please wait a minute and try again.';
      }
      showError(message);
    } catch {
      showError('Network error. Please check your connection and try again.');
    } finally {
      pending = false;
      submitBtn.disabled = false;
      submitBtn.textContent = 'Sign Up Now';
    }
  });
}

if (typeof document !== 'undefined') {
  bindTruInteractions();
}
