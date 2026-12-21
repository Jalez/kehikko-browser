Feature: Reloading with the browser's own keys
  I press the keys I reload a page with in any browser, and the page Browser shows is loaded again.
  Browser itself stays as it is: only the page it shows reloads.

  @UC-BROWSER-34
  Scenario: F5 reloads the page shown while I am typing into it
    Given Browser shows a page
    And the keyboard is in that page
    When I press F5
    Then the page shown is loaded again
    And Browser's own page was not reloaded

  @UC-BROWSER-35
  Scenario: Cmd+R (Ctrl+R off a Mac) reloads the page shown while I am typing into it
    Given Browser shows a page
    And the keyboard is in that page
    When I press Cmd+R, or Ctrl+R off a Mac
    Then the page shown is loaded again
    And Browser's own page was not reloaded

  @UC-BROWSER-36
  Scenario: The keys reload the page shown wherever the keyboard is in Browser
    Given Browser shows a page
    And the keyboard is in Browser's address field
    When I press Cmd+R, or Ctrl+R off a Mac
    Then the page shown is loaded again
    And Browser's own page was not reloaded

  @UC-BROWSER-37
  Scenario: The keys do nothing while nothing is shown
    Given Browser shows nothing
    When I press F5
    Then Browser's own page was not reloaded
