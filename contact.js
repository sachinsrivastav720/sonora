const contactForm = document.getElementById("contactForm");
const contactStatus = document.getElementById("contactStatus");
const contactSubmit = document.getElementById("contactSubmit");

contactForm.addEventListener("submit", async event => {
  event.preventDefault();

  if (!contactForm.checkValidity()) {
    contactStatus.textContent = "Please complete every field correctly.";
    contactStatus.className = "contact-status is-error";
    contactForm.reportValidity();
    return;
  }

  const formData = new FormData(contactForm);
  const body = {
    name: String(formData.get("name") || "").trim(),
    email: String(formData.get("email") || "").trim(),
    subject: String(formData.get("subject") || "").trim(),
    message: String(formData.get("message") || "").trim()
  };

  contactSubmit.disabled = true;
  contactSubmit.textContent = "Sending...";
  contactStatus.textContent = "";

  try {
    const response = await fetch("/api/contact", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Your message could not be sent.");

    contactStatus.textContent = data.message;
    contactStatus.className = "contact-status is-success";
    contactForm.reset();
  } catch (error) {
    contactStatus.textContent = error.message || "Your message could not be sent.";
    contactStatus.className = "contact-status is-error";
  } finally {
    contactSubmit.disabled = false;
    contactSubmit.textContent = "Submit Message";
  }
});
