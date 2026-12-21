Feature: The page Browser shows
  The page fills Browser's view at its real size, like a page in any browser, and once it is there nothing is left over it.

  @UC-BROWSER-31
  Scenario: The page is laid out at the size of Browser's view
    Given Browser shows a page
    Then the page is laid out at the size of Browser's view

  @UC-BROWSER-32
  Scenario: The page follows when Browser's view is resized
    Given Browser shows a page
    When Browser's view is made smaller
    Then the page is laid out at the size of Browser's view

  @UC-BROWSER-33
  Scenario: Nothing is left over a page that has loaded, even one that never changes
    Given Browser shows a page
    Then nothing covers the page, without my moving the pointer
